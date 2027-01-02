# Repository map

What every directory of this repository holds, file by file. [AGENTS.md](../AGENTS.md#repository-map) has the one-line version; before you change a directory, read its section here and the doc it names. Each heading is the path, so search for it (`### src/space/bus/`).

Keep this file true when you add, move or remove files: `scripts/agents-map.test.ts` fails when a section here or a path it names in `docs/`, `src/` and the other top-level folders no longer exists, and when a doc under `docs/`, or a source file of `src/cli/`, `src/space/` or `src/web/` whose folder has a section here, is not named in that section.

## Top-level directories

### .claude/

Shared development launch configuration; local worktrees remain ignored.

### .claude/skills/verify-space/

The `verify-space` skill for proving a panel change: `control-space.ts` (`bun run control-space`: an isolated Server and headless Chrome, driven like a user, with screenshots and console and network evidence), `SKILL.md`, `features/` (a card per panel area: how a person reaches it and the drive commands, run live), and `e2e/`, the panel's base-feature regression suite (`bun run e2e`, [testing.md](testing.md#panel-regression-suite)): `cases.yaml` (the case list), `cases.ts` (its shape and checks, `cases.test.ts`), `speech.ts` (the stand-in speech service of the `speech: true` cases) and `run.ts` (one throwaway Server with the stand-in Claude runtime and one Chrome, or the Electron client, driven over the DevTools protocol, cases in parallel browser contexts, a report with screenshots of failures).

### .githooks/

`pre-push` runs `bun run check`; enable it once per clone with `bun run hooks`.

### .github/workflows/

- `core.yml` (typecheck and tests; the tests on Windows, in two halves; the Electron client's typecheck, tests and bundle), called by `check.yml` and `release.yml`; `check.yml` on pushes to `main` and pull requests: `core.yml`, and by the files changed (its `changes` job) the Electron client's unpacked package with the Server payload built and checked on Linux x64 and arm64, macOS and Windows (`desktop/`, `release/`, the root's dependencies or Bun version), its desktop self-test on each system (the same without `release/`), the Android client's JVM tests, and the iPhone client's tests and Mac Catalyst build; all of them when `check.yml` or `core.yml` changes, none for the push of a release commit alone, which its tag's run checks; `prices.yml` (builds the price catalogue from `src/space/prices/tables`, reports what it changes and uploads it to the bucket every Space fetches; off until the repository variable `PRICES_PUBLISH` is on)
- `release.yml` (a `v*` tag: `core.yml`, then AI Space Desktop for macOS and Linux on x64 and arm64 and Windows on x64, each job building its Server payload, smoke-testing it where the runner's CPU runs it, on Linux installing it twice and uninstalling it, packaging it inside the client and checking it there, signed and notarized on the Mac when the `release` environment's secrets exist; each job uploading the payload it built as `server-<os>-<arch>`; a draft GitHub Release, only when every build job succeeded, with the clients, those Server archives, the one-command `install.sh` and `install.ps1`, `SHA256SUMS` and `manifest.json`, each file once under its versioned name; on Linux (x64 and arm64) electron-builder runs on Electron's Node because Bun's streams stall there)
- `mirror.yml` (a published release, or by hand with a tag: `release/mirror.ts` copies it to the R2 bucket behind bucket.ai-space.me in the `release` environment).

`.github/actions/macos-signing/` imports the certificate the Mac jobs sign with, a Developer ID or the self-signed one.

### bin/

`space`, the launcher of the `space` command.

### data/

Runtime data (SQLite), ignored by git.

### deploy/

- `ai-space.service` (user-level systemd unit)
- `install.sh` (installs the unit on a machine: the source install of a headless machine, and the last step of a release archive's installer; `AI_SPACE_SKIP_SERVICE=1`, for tests and CI only, stops before the service)
- `post-receive` (bare-repo hook for git-push deploys: install, health check by commit and deploy id, rollback, one deploy at a time; docs/install.md#git-push-deploys)
- `update-hook.sh` (`install.sh` keeps a machine's copy of that hook current).

**Checks.** A change to `deploy/install.sh` is a change to the Server archive: run the checks in the `release/` section.

### deploy/relay/

`ai-space-relay.service`: the systemd unit of a relay (docs/remote.md#running-a-relay).

### deploy/feishu-oidc/

Cloudflare Access's Feishu authorization-code bridge, isolated from the Space runtime: Worker, Bun tests, and deployment/rollback script.

Setup and boundaries in `docs/cloudflare.md#feishu-login`.

### docs/

The project's documentation: this section is the index of every doc, by topic (the README's table lists the main ones). A new doc gets a line here; `scripts/agents-map.test.ts` fails without it.

Pictures: `logo.svg` is the ai-space mark, drawn into the desktop client's icons, tray and pages and the phone clients' icons (`desktop/electron/package.ts`, `desktop/electron/build.ts`, `mobile/ios/scripts/icons.swift`); `logo.png` is the READMEs' logo; `design-guidelines-examples.svg` is the light and dark sketch `design-guidelines.md` links; `docs/images/architecture.light.svg` and `architecture.dark.svg` are the READMEs' architecture figure, exported from a whiteboard app board (the PR that added them names it).

Getting started:

- `install.md` (first install on a server)
- `install-by-agent.md` (the same install done by a coding agent: order, stops, checklist)
- `ingress.md` (why the outside reaches a space through a tunnel and not an open port)
- `cloudflare.md` (every Cloudflare object a space uses, which tool manages it, and the `cf` commands; the connector stays `cloudflared`)
- `release.md` (cutting a release, what it contains: AI Space Desktop carrying the Server and standalone Server archives with one-command installers, the R2 mirror, signing secrets, installing, upgrading and rolling back the Server, what outside this repository must follow)
- `editions.md` (the Server and Client editions: what each contains, the line between them, the work before each can ship; the Server carried by AI Space Desktop, installed standalone via one-command installers, or from source, the Local edition's retirement, the native desktop clients' removal)
- `machines.md` (what a session knows about the machine it is on, the portable-skill rule, the pitfalls).

Platform services, one doc each:

- `scheduler.md` (scheduled and event-driven tasks)
- `events.md` (the bus: http and stream deliveries, calls between apps, the catalogue, external consumers)
- `harness.md` (ai-space's own agent harness: what it does, its protocol, files, sandbox and eval)
- `hooks.md` (webhooks: signed requests from outside that start tasks)
- `messengers.md` (talking to an agent from a chat app, Feishu first)
- `notify.md` (chat notifications, the inbox and replying from it)
- `model.md` (model calls and the usage ledger)
- `model-gateway.md` (the terms AI runtime, model gateway and model provider; the built-in model gateway: `gateway.yaml`, passthrough and its limits, routes, who may call it, failover, the trace; another gateway by its address)
- `model-tiers-and-modes.md` (the model selection and completion request contract across Claude Code and Codex)
- `model-machines.md` (naming a machine in a model, `machines:`, answers through a peer in either direction instead of a runtime's `ssh:`, the ledger and status table by machine)
- `runtimes.md` (the runtime adapters and `runtimes.yaml`)
- `speech.md` (speech: one contract over self-hosted and API providers, `providers.yaml`, fallback, voices, the live protocol, the ledger)
- `prices.md` (every price ai-space uses, from one module: where to change one, the published catalogue)
- `storage.md` (where an app keeps its data: a database, blob stores), `backup.md` (snapshots, retention, verify, restore)
- `ops.md` (the watch over the Space: problems with services, tasks, backups, the machine and its peers, their notifications, the Operator and the Platform Engineer)
- `supervision.md` (who runs the apps' services: `SPACE_SUPERVISOR=space|operator`, the unit, reconciling)
- `router.md` (one wildcard tunnel rule and a proxy on loopback whose configuration ai-space writes: a hostname for every app without a registration)
- `peers.md` (one panel over several machines)
- `mesh.md` (a self-hosted private network for the hub and its peers)
- `cross-machine.md` (proposal: one gateway for every package's page and API from another machine, the roads to it, service tokens, and the staged retirement of the spec-1 paths)
- `auth.md` (built-in sign-in: modes, sessions, the access policy of every route)
- `remote.md` (remote access from a phone: the relay, names and certificates, pairing, the remote entry, running a relay)
- `terminal.md` (the web terminal and its trust boundary)
- `browser.md` (agents' browser: accounts, tasks, the person taking a page over from a phone)
- `desktop.md` (another machine's screen as a video stream: the host helper, pacing, the viewer)
- `livedesk.md` (Live Desk: one realtime model that hears the person, watches this screen, speaks and acts on it at once; the three layers of reading the screen, two pointers (acting in the background), the tools, interrupts and safety, the dry run, what each system can do)
- `orders.md` (a spoken order handled by a built-in Director, one agent delegating to another, also on another machine, with stop and added messages, and the old path's import, retiring which is still a proposal; topics from GitHub issues, goals, races, and the background of the development capabilities built with worktrees, sessions, inbox replies, budgets and memory)
- `permissions.md` (what an agent may do: one level and three switches for the Space, with exceptions per agent, app and project, and how a turn asks the person)
- `worktrees.md` (the git worktree of a piece of work, made and recorded by the platform: its changes and comments, its pull request, races)
- `sessions.md` (chat sessions: fork and full-text search)
- `chat.md` (conversations for apps' pages and the embeddable widget)
- `talks.md` (the conversations apps start from a button: the routes, the page's script, how the person is asked first, and the limits)
- `assistant.md` (one assistant entry for every app: the `assistant:` manifest section, the routes on the app's own origin and who may reach them, the machine and model an app agent's chat runs on, kept per app agent)
- `chat-cards.md` (the cards under an agent's reply that show what its tools did, with Undo: the contract and how ai-space implements it)
- `pages.md` (W-Pages built in: published pages on their own loopback listener, versions and rollback, comments that go back to the conversation that published a page, `space pages`, the import from the wpages app)
- `shortcuts.md` (actions run from the command box and the Shortcuts panel: catalogue, app actions, runs, the API)
- `usage.md` (opens and time in use of apps and agents, the heartbeat script, the Space's uptime)
- `feedback.md` (the Fix this button on app pages, the Fix Engineer, its trust boundary)
- `develop.md` (the Develop page: a coding agent working in a directory of this machine, its changes, files, terminal, preview and pull request)
- `time.md` (the time and timezone contract for apps: storage, APIs, scheduling, interfaces, prompts)
- `i18n.md` (languages of the panel and the manifest's `i18n:` section).

Apps:

- `app-spec.md` (the app contract)
- `app-studio.md` (apps made and changed inside ai-space: the template, `space app create`/`build`, the API)
- `app-catalog.md` (the app catalog: `catalog.json`, package and source installs and upgrades, publishers, the App Store)
- `app-packages.md` (application packages and connected Spaces: the package format, offline installs, grants between Spaces)
- `package-migration.md` (moving a source application to an installation package)
- `package-validation.md` (the acceptance lanes of the first package implementation)
- `rust-apps.md` (how an app written in Rust meets the app contract).

Clients and panel:

- `panel.md` (web UI, chat, widgets)
- `work.md` (Progress: the work on every connected machine on one page for a phone, the reading for a home screen, answering what an agent asks from afar)
- `unified-shell.md` (proposal: one entry for conversations, apps and dashboards; one conversation record, child conversations, components, peers' conversations merged)
- `dashboards.md` (dashboards, components and made widgets: the cards, the page, the component's frame and bridge, a widget's content and checks, a card in a conversation, the commands, who may call, routes)
- `interface.md` (how the shell is changed by asking: look, layout and parts, the colours it takes, the way back, the commands, routes)
- `electron-desktop.md` (AI Space Desktop, the Electron client for macOS, Windows and Linux, and the Server it carries)
- `design-guidelines.md` (the panel's visual and interaction rules, marked implemented or proposed, with `design-guidelines-examples.svg`)
- `ui-kit.md` (Space Tiles, the built-in apps' stylesheet at `/_space/ui.css`)
- `cli.md` (the one `space` command: nouns, verbs, flags, exit codes).

Engineering:

- `repository-map.md` (this file)
- `testing.md` (the test runner, the temporary home every test gets, golden files)
- `roadmap.md` (what a space still owes its apps, compared with what an operating system gives its programs, and in what order)
- `dev/` (engineering notes, below).

### docs/dev/

Engineering notes on work done: what was measured, what was changed and why.

- `ios-scroll-performance.md` (the iPhone launcher's dropped frames on widget cards)
- `web-chat-parity.md` (a review of chat behaviour across the native Mac client, since removed, and the web panel)
- `mutation-testing.md` (how to run `bun run mutate` and read its output)
- `open-relay.md` (opening the relay at relay.ai-space.me to everybody: what to decide, the steps, the checks, the way back).

### plugins/

Claude Code plugins that come with ai-space, as a marketplace (`.claude-plugin/marketplace.json`):

- `space-link/` (lists sessions started outside ai-space on the Progress page and lets them be allowed or refused there: `hooks/hooks.json`, and `hook.sh`, which reports and waits; raise `version` in `.claude-plugin/plugin.json` with a change). Design notes and how to install it in `docs/work.md`; `claude plugin validate plugins/space-link` checks it, `src/space/work/outside-hook.test.ts` runs it.

### release/

Building the release (docs/release.md), which publishes AI Space Desktop (the Server inside) and the same Server archives on their own:

- `server.ts` (the Server archive for any system and CPU, `--os --arch`, Windows included: committed tree, pure-JS production dependencies, the pinned Bun, downloaded and checked against Bun's `SHASUMS256.txt` for another target, `RELEASE.json`, and `payload.json` beside it; `--if-stale` keeps a current one)
- `install.sh` (goes into the archive: releases side by side under `~/.local/share/ai-space`, `current`, rollback when the health check fails)
- `install.ps1` (the same for Windows: the program under `%LOCALAPPDATA%\ai-space` with a `current` junction, the `space.cmd` command and, where the execution policy lets scripts run, `space.ps1`, the Task Scheduler service)
- `get.sh` and `get.ps1` (the one-command Server install, published as the release's `install.sh` and `install.ps1` that `curl -fsSL https://ai-space.me/install.sh | bash` and `irm …/install.ps1 | iex` reach: the archive for this machine from the R2 mirror or GitHub, checked against `SHA256SUMS`, its own installer run with `AI_SPACE_INSTALLED_BY=script`; they refuse a Server from a source checkout)
- `smoke.ts` (start an archive with no Bun on PATH, upgrade it on the same workspace)
- `manifest.ts` (`SHA256SUMS`, `manifest.json` with each file's `stable` name for the mirror, release notes; refuses any file but the clients, the Server archives and the two installers, each once under its versioned name, and a release that lacks one)
- `mirror.ts` (the R2 mirror of a published release, run by `.github/workflows/mirror.yml`: `releases/v<version>/` from the GitHub release, `latest/` holds only `SHA256SUMS`, `manifest.json`, `install.sh` and `install.ps1` while the Cloudflare Worker 302-redirects versionless download names via `manifest.json`, one version kept; `--dry-run`)
- `electron.ts` (AI Space Desktop, the Electron client: its dmg and the zip it updates itself from, NSIS installer (x64 only), or AppImage and tarball for the system it runs on, through `desktop/electron/package.ts`, then the check of the Server inside each package; `--dir` for an unpacked app only, `--check-payload <dir>` for the check only).

**Checks.** A change to the Server archive (`release/server.ts`, `release/install.sh`, `release/install.ps1`, `deploy/install.sh`, or what goes into the archive) also builds one, `bun release/server.ts --out <dir> --os <linux|macos|windows> --arch <x64|arm64>` (any target from any host), and smoke-tests an archive of this machine's system and CPU with `bun release/smoke.ts <dir>/ai-space-*.tar.gz`. Never run an archive's installer under a temporary `HOME` on a machine with its own Server without `AI_SPACE_SKIP_SERVICE=1`: the service's name is fixed per user and would be replaced. The root `bun test` finds its tests too (Bun 1.3 cannot leave a folder out of discovery), so they import only Bun, the repository's files and the root's dependencies, never Electron or another package only that folder has.

### scripts/

`deploy.ts` (`bun run deploy`: main to the deploy remotes one at a time, a canary first, the check run once; docs/install.md#git-push-deploys; tested in `deploy.test.ts`), `prices.ts` (`bun run prices build|check`: the price catalogue of this checkout and what it changes against the published one) and `sync-model-watch-prices.ts` (`bun run sync-prices`: Model Watch's prices into `src/space/prices/tables/model-watch.json`).

Design in `docs/prices.md`.

`test.ts` (`bun run test`: the test files across worker processes), `test-home.ts` (the test preload: every `bun test` with a temporary home), `test-env.ts` (what a hermetic test environment is), `test-home.test.ts` with `fixtures/home-probe.ts` (the guard proved from outside); docs/testing.md.

The static checks `bun run check` runs (AGENTS.md#validation): `boundaries.ts` (`bun run boundaries`: the import rules between the repository's parts, on the TypeScript parser; tested in `boundaries.test.ts`), `boundary-casts.ts` (`bun run boundary-casts`: no file gains an unchecked cast of parsed data, `JSON.parse(s) as T` and the like, over its count in `boundary-casts.json`, a baseline that only goes down; `--update` lowers it, `--list` prints every cast; tested in `boundary-casts.test.ts`) and `local-iso-slice.grit` (a Biome rule for docs/time.md, loaded by `biome.jsonc`). Biome's config is `biome.jsonc` and knip's `knip.jsonc`, at the root.

`mutate.ts` (`bun run mutate`: mutation testing, docs/dev/mutation-testing.md) with `mutate/`: `mutators.ts` (the mutation sites of a file on its syntax tree), `typecheck.ts` (whether a mutant still compiles), `graph.ts` (the import graph and the tests that reach a file), `planner.ts` (each file's sample, in a worker thread), `runner.ts` (scratch copies and one `bun test` per mutant), `report.ts` (scores and per-case kill counts), `focus.ts` (the second look at a case that killed nothing), and their tests.

`package-pilot.ts` (`bun run package-pilot <keep checkout>`: repeatable migration evidence for application packages, the keep app's spec-1 checkout packed, installed, upgraded and rolled back in a fresh temporary workspace, `evidence.json`; docs/package-validation.md).

`livedesk-operator-bench.ts` (`bun run livedesk-bench --picture <screenshot>`: Live Desk's Operator request replayed against its model with variants of the picture, the tools and the request, nothing on the screen touched; docs/livedesk.md#the-operators-budget).

`harness-eval/` (`bun scripts/harness-eval/run.ts`: ai-space's own agent harness and Claude Code on the same tasks with the same model; docs/harness.md#the-eval): `run.ts` (the runner, what is judged and kept), `types.ts` (what a task, a run and a result are), `tasks/` (the tasks by feature), `checks.ts` (what they are judged by), `driver.ts` (one conversation over the `stream-json` protocol), `events.ts` (calls and the step list read from the stream), `engines.ts` (how each engine is started), `relay.ts` (the model's address: the key, the count, the faults), `model.ts` (where the model answers, from gateway.yaml), `sandbox.ts` (the outer sandbox), `report.ts` (the Markdown), `testing-engine.ts` (a stand-in engine for the tests).

`relay-load.ts` (`bun scripts/relay-load.ts`: what a relay costs in memory, per idle Space and per connection, with everything on this machine; docs/remote.md#what-one-machine-holds).

`agents-map.test.ts` keeps AGENTS.md's Repository Map and this file in step with the tree, and AGENTS.md under its size limit. `verify-space.test.ts` imports the verify-space skill's tests so the root `bun test` runs them.

### skills/

Shared skills apps reference as `space:<name>`; one directory per skill with a `SKILL.md`.

`app-fix/` is the Fix Engineer's procedure, with `scope.ts`, the check it runs before every commit, `verify-app.ts`, the screenshots of an app's pages it takes as proof (its in-page probes in `app-fix/page-probes.ts`), and `cdp.ts`, the DevTools client both it and `control-space` use.

`app-icons/` makes an icon pack for the panel in a style the operator describes (`scripts/icons.ts`: tiles, preview, install).

`app-studio/` tells an agent how to make and change apps inside the Space.

`notify/` tells an app's agent how to send a notification.

`publish-page/` tells an agent how to publish a page with `space pages` and which of W-Pages' nine kinds to use (`kinds/<kind>.md`, and `SKILL.md` for a plain page), with a complete example of the others but the design in `examples/` (docs/pages.md).

`space-app/templates/` is the spec-1 app `space app new` copies; `space-app/package-template/` is the spec-2 app `space app create` starts from, with `.github/workflows/release.yml`, the release workflow a published app copies.

## src/ and src/cli/

### src/

Source code.

Entry point is `src/index.ts` (boots Space services and serves the Space API).

Tests sit next to the code they test and are named `*.test.ts`.

### src/cli/

- the `space` command (`bin/space`, also `bun src/index.ts <command>`; design in `docs/cli.md`): `main.ts` (nouns, aliases of the older spellings, global flags, help, exit codes)
- `types.ts` (what every command sees: the `Ctx` `main.ts` builds per invocation, its `Io`, the exit codes)
- `args.ts` (hand-written flag parser)
- `client.ts` (URL and token resolution, fetch, JSON and SSE readers)
- `output.ts` (tables, relative times, formatters)
- `common.ts` (JSON bodies, confirmations, progress lines, the app a command acts as), `task-view.ts` (task lookup, schedule and target text), one file per noun (`code.ts` (`space` alone, `space code` and `space -p`: the flags and which conversation to open, docs/cli.md#space-in-a-terminal), `dashboard.ts`, `component.ts` and `widget.ts` (docs/dashboards.md#commands), `interface.ts` (docs/interface.md#commands), `status.ts`, `remote.ts` (`space remote`: a device let in from a terminal, docs/remote.md#in-a-terminal), `relay.ts` and `relay-main.ts` (the command without the panel, for a machine that is only a relay; docs/remote.md#running-a-relay), `browser.ts` (docs/browser.md), `app.ts` with `app-new.ts`, `app-deploy.ts`, `app-exec.ts` (`space app exec`, docs/model-machines.md#the-app-there-the-conversation-here), `app-studio.ts` (`space app create`/`build`, docs/app-studio.md), `app-catalog.ts` (`space app catalog`, and `install`/`upgrade` by app name) and `app-package.ts` (`space app pack`, `inspect-package`, `packages`, `open`, `rollback`, `remove-package`, `release`, `keygen`, and a package file's install: offline application packages), `task.ts`, `logs.ts`, `model.ts`, `notify.ts`, `backup.ts`, `chat.ts`, `event.ts`, `consumer.ts`, `hook.ts` (`space hook`, docs/hooks.md), `messenger.ts` (`space messenger`, docs/messengers.md), `peer.ts`, `auth.ts` (`space auth`: the owner's password and sessions on `space.db` directly, docs/auth.md), `memory.ts` (`space memory`: the agents' memory files), `mesh.ts` (`space mesh status`, docs/mesh.md), `ops.ts` (`space ops`, docs/ops.md), `usage.ts` (`space usage`, docs/usage.md), `develop.ts` (`space develop`: the Develop page's projects and sessions, docs/develop.md#the-command), `delegate.ts` (`space delegate`, from a Director turn), `harness.ts` (`space harness`: ai-space's own agent harness as a process, docs/harness.md#protocol), `worktree.ts` (`space worktree`, docs/worktrees.md) with `worktree-diff.ts` (`space worktree diff`: the changes as a patch, `--stat`) and `worktree-pr.ts` (`space worktree pr`: the pull request, `--send checks|comments`), `orders.ts` (`space orders import`, `space orders schedule`) with `orders-issues.ts` (`space orders from-issue`, `space orders issues`) and `orders-goal.ts` (`space orders give`, `space orders goal`), `pages.ts` (`space pages`, docs/pages.md#the-command), `connection.ts` (package connections and grants), `router.ts`, `api.ts`, `lifecycle.ts` for `init`/`setup`/`start`/`install-defaults` (the walk-through of `setup` is in `setup/`), `service.ts` for `service` (ai-space's own background service), `upgrade.ts` (`space upgrade`: a release installation's Server archive, downloaded or at hand), `uninstall.ts`, `open.ts`, `completion.ts`)
- `testing.ts` (the scripted-fetch runner the tests use); `testing-golden.ts` (golden transcripts: a verb's whole body run against a scripted Server, compared with `__golden__/<noun>.txt`, docs/testing.md#golden-files).
- `__golden__/` holds those transcripts, one file per noun's test (`router.txt`, `app-catalog.txt`, `backup.txt`, `model.txt`, `task.txt`, `app.txt`, `develop.txt`), and the files `app new` writes (`app-new-space.yaml`, `app-new-files.txt`).

Every verb calls a route of the running ai-space; only the ones that must work with it down touch the disk.

### src/cli/code/

`space` in a terminal (docs/cli.md#space-in-a-terminal): a conversation with the Developer in a directory of this machine or of a peer.

- `types.ts` (the shapes between the session, the screen and the command)
- `space.ts` (machines, projects and conversations; opening a new or an earlier one, here or on a peer)
- `session.ts` (one conversation: its turns, messages added or queued, approvals, settings, what the panel or the phone does in it)
- `wire.ts` (following a stream over a line that drops; a message sent once)
- `history.ts` (the transcript as turns), `context.ts` (how full the context is)
- `print.ts` (`space -p`)
- `ui/`: `index.ts` (what the command opens; loaded only then), `screen.ts` (the conversation: keys, draft, turns), `transcript.ts` and `steps.ts` (turns as lines), `approval.ts` (approvals and questions) with `keys.ts` (answering told from writing), `plan.ts` (the to-do list), `list.ts` (choices), `commands.ts` (`/help` and the others), `status.ts` (the lines around the editor), `output.ts` (Ctrl+O), `strings.ts` (English and Chinese), `theme.ts` (colours, and control characters taken out), `main-screen.ts` (what reaches the terminal: input cleaned, lines cut to the width, the scrollback kept), `terminal.ts` (giving the terminal back), `testing.ts` (a terminal that is read)
- `testing-space.ts` (a Space and a peer for the session's tests), `testing-command.ts` (a scripted Space and screen for the command's)

### src/cli/setup/

The interactive `space setup` command:

- `setup.ts` (the walk-through: the basic install (bun, one logged-in runtime, the user service manager; git optional; core values; who runs the services), then the optional extensions `github`, `ingress`, `backup`, `notifications`, `peers`, each also `setup <extension>`; verification (test message, S3 list, peer snapshot), in-place `.env` update, and a closing report of the basic install and each extension's state)
- `tools.ts` (the basic install's host tools checked)
- `extensions.ts` (the extensions, when each is on, and its tools: `gh`, the tunnel's `cloudflared` unit, the optional `cf` login, `caddy`, `tar`/`zstd`, checked only when it is on)
- `cloudflare.ts` (the Cloudflare objects a space needs (tunnel, ingress, DNS, Access, R2 bucket, peer service token) and the `cf` CLI commands that create them, in order; `setup` prints them; inventory in `docs/cloudflare.md`).

Procedure in `docs/install.md`.

### src/space/

Space layer services shared by every app.

One directory per service.

Barrels: a service directory's `index.ts`, where there is one, only re-exports the names `src/index.ts` wires at boot (`pages/index.ts`, the `Pages` service itself, is the one with code). It is the boot file's view of the service, not a gate: every other file (another service, the command line, the panel, scripts, tests) imports the file that defines the name, which keeps the panel's bundle off a barrel's Bun-only neighbours and makes the import say where the name lives. A directory that `src/index.ts` does not boot from needs no `index.ts` (`checks/`, `deploy/`, `manifest/`, `mesh/`, `packages/`, `team/`). `bun run boundaries` enforces the import side (rule 6 in `scripts/boundaries.ts`); its `BARREL_IMPORTERS` lists the importers from before the rule and only shrinks.

`workspace.ts` defines the `~/.ai-space` layout, creates it, discovers apps and loads the workspace `.env`.

`workspace-init.ts` is what `space init` and `install-defaults` do to a workspace: create it with a new `.env` and the `runtimes.yaml` of the agent CLIs found, clone the default apps (or run their installers), link the skills, write the router's first Caddyfile.

`frontmatter.ts` reads the front matter of a SKILL.md or a memory: as YAML, or line by line where it is none.

`skills.ts` links the shared skills and every app's skills into `<workspace>/.claude/skills/` (Claude Code) and `<workspace>/.agents/skills/` (Codex) on boot, `init` and each workspace sync.

`guide.ts` generates the workspace `AGENTS.md` (template with a "This machine" section from `SPACE_NAME`, hostname, user and workspace path, plus the operator's `AGENTS.local.md`, written once) and links `CLAUDE.md` to it, on boot, `init` and each workspace sync, for sessions of any agent tool started by hand there.

`app-bar.ts` is the system bar's messages and script response (docs/app-spec.md#the-system-bar). `letter-key.ts` is the letter of a key press for a shortcut, on any keyboard layout; `shell-keys.ts` passes the shell's ⌘K and ⌘B on from an app's page and a component's frame. `parse-url.ts` reads an address that may be none; code that runs in a page uses it instead of `URL.canParse`, which an older Android web view lacks (`src/web/web-view.test.ts` checks). `decode.ts` is the decoder kit for data that crosses a trust boundary (request bodies, other machines' answers, files people edit, CLI output): composable decoders that take `unknown`, return typed values and throw a `DecodeError` naming the source and the path; `decode(json, decoder, source)` parses and decodes in one step, `bodyFields` reads a JSON body's fields, `isFields` is the one test for a plain mapping the hand-written parsers use. Pure, so the panel may import it.

`sqlite.ts` is how ai-space opens and migrates its own `bun:sqlite` databases: `openSpaceDb(path, options)` opens the file (or `:memory:`) with the pragmas the stores sharing `space.db` agree on (WAL, a 5 s busy timeout) unless the options say otherwise, and `addMissingColumns(db, table, { column: decl })` is the stores' one migration step. Not the apps' database client, which is `storage/db.ts`.

`file-download.ts` sends a file of this machine to save: an attachment no browser opens as a page, streamed, in parts for a `Range` (`rangeOf`, which the published pages use too).

`encoding.ts` tells UTF-8 from the GBK that Chinese Windows writes (`gbkText`, `looksChinese`), for the Files panel and the names in a zip, and makes a GBK page UTF-8 (`utf8Html`).

`http.ts` is how a Space route answers: the route `Handler` type (`RouteRequest`, Bun's request with the path's params) and `json(body, status | { status, pretty, headers })` / `error(status, message)` (`{ ok: false, error }`), compact JSON with `application/json; charset=utf-8` and `cache-control: no-store`; the services' routes answer through it, and an answer that differs on purpose keeps its own helper with a comment saying why. `compress.ts` packs the answers worth it: `gzipped(req, res)` for one JSON answer, `packReads(routes)` for the panel's larger reads by name ([panel.md](panel.md#compressed-answers)).

`testing-gen.ts` is for tests only: a seeded PRNG and `checkSequences`, which runs generated operation sequences against a model and the real code and shrinks a failing one; CI runs fixed seeds, `SPACE_TEST_SEEDS=N` runs seeds 1..N.

`testing-golden.ts` is for tests only: `expectGolden` compares a generated file another program reads with its copy in `__golden__/` beside the test (`services/__golden__/` for the unit and LaunchAgent `space service install` writes, `ai-space.service` and `ai.space.server.plist`, and for the apps' units and LaunchAgents, with `packages/__golden__/`).

`testing.ts` is for tests only: what they need from the host and Windows gives differently (`removeTemp` for a scratch directory, `CAN_SYMLINK`, `WINDOWS`, `rejection` for a promise that settles on socket traffic, where `expect().rejects` would hang); a test of something Windows does not have skips itself there with a one-line reason.

## src/space/: directories

### src/space/agents/

Chat with agents:

- `index.ts` (what the rest of ai-space imports)
- `images.ts` (the pictures a chat message carries, shared by the native and web chat: their shape, types and limits, checked; never a path or URL from a client)
- `steps.ts` (a turn's ordered work from Claude's and Codex's normalized events: tool calls, approvals and questions, added messages, background jobs; pure, shared by the web and the terminal chat)
- `todos.ts` (a to-do list as Claude's and Codex's tools write it, and how far it is; pure)
- `anchor.ts` (the page context a chat carries, docs/panel.md#page-context: the anchor a new conversation begins with and one message's attachment, cleaned (shape, limits, `redact`), the marked data blocks put before the message, and taken back off a restored transcript)
- `reply-images.ts` (a picture an agent's reply names by its path on this machine, served through its conversation: picture types by absolute path only, the size cap; the route checks the agent's own output named it)
- `reply-files.ts` (a file an agent's reply links to, saved through its conversation: which links count, the hidden files and secrets held back, why a file is not sent)
- `runtime.ts` (a run's events as SSE)
- `run-source.ts` (on whose account a turn runs, kept with its run: what a failure is told by)
- `runs.ts` (chat turns as background runs: event buffer with sequence numbers, `agent_runs` in space.db, stop, timeout, shutdown)
- `sessions.ts` (recent sessions, retained skill-intent context, sessions listed besides the newest ones, a fork's parent; docs/sessions.md)
- `window.ts` (a part of a transcript, cut where a turn begins) with `window.test.ts`, which holds it to the turns the page builds
- `search.ts` (the full-text index of every agent's sessions: `session_messages` and its FTS5 table, fed as turns end and backfilled once; docs/sessions.md#search)
- `skill-context.ts` (bounded app-owned skill loading)
- `cards.ts` (chat cards: card lines out of tool results, checked, the tokens of their actions; docs/chat-cards.md)
- `delegations.ts` (delegation, docs/orders.md#delegation: start, say, stop, following the delegate here or on another machine, result delivery, restart)
- `children.ts` (what a conversation may start and at which level: depth, count, the owner's switches; docs/orders.md#children-of-children)
- `delegation-store.ts` (the record: `delegations` and `delegation_notes`)
- `run-tokens.ts` (the run tokens: one secret per conversation, bound to its running turn and that turn's permission level)
- `delegations-remote.ts` (what delegation needs of the peers, a run's event stream read)
- `delegations-api.ts` (`/api/delegations*`, races included)
- `delegation-view.ts` (the shapes and labels the web shares)
- `races.ts` (a race, docs/orders.md#race: `delegation_races`, the model check, one racer per model with its lane, the one message once all ended, stop, pick, restart) with `race-view.ts` (the shapes the web shares)
- `sent.ts` (the messages taken, by their `requestId`: a repeat is answered with the run that has it; docs/panel.md#a-message-is-taken-once)
- `inbox-reply.ts` (a chat session as an inbox reply target: a reply is a message in it, its turn's approvals answered from the thread; docs/notify.md#replying-from-the-inbox)
- `turn.ts` (a chat turn started in process, the one way orders, groups, delegations, inbox replies and the Fix Engineer start one: the request to the chat route, the in-process options the route reads back (delegation, no run token, trigger), the run id or the refusal; an agent id's `app/name` parts)
- `builtin-marks.ts` (the built-in agents' line drawings, pure, for the panel too), `builtin-avatars.ts` (the same as pictures, served as `/api/agents/space/<name>/avatar`), `builtin.ts` (the built-in agents, the one place they are defined: each one's name and full id `space/<name>`, their views, the tools the Director and the Engineer run without an approval, which of them keep memory), `builtin.test.ts` (pins the ids, a stored contract)
- `implicit.ts` (docs/panel.md#an-app-without-an-agent: `<app>/assistant` for an app that declares no agent, `agentOf`, an app's source in `app-src/` and how a change to it is finished, the prompt parts)
- `away.ts` (docs/model-machines.md#the-app-there-the-conversation-here: an app's agent of another machine run on this one, its name `<app>@<peer>` and its prompt; shared with the web) with `away-serve.ts` (the app's side, peer routes: what the app tells its agent, one command of it run) and `away-api.ts` (`POST /api/away/exec`, a running turn's command taken to the app's machine)
- `choices.ts` (the answers a reply ends with, `[[choices: …]]`: what agents are told, and the line taken out of a reply; shared with the web)
- `assistant-prompt.ts` (Space Assistant's prompt: the workspace, and what it can do here)
- `api.ts` (HTTP routes, a turn's agent resolved)
- `memory.ts` (an agent's memory, docs/app-spec.md#memory: the directory of a scope, the prompt section with the capped index, the index generated from the files' frontmatter per machine, the guarded file reads and writes)
- `memory-sync.ts` (the workspace memory on every machine, docs/app-spec.md#memory-on-several-machines: the peer routes, the hub's rounds with conflicts kept as copies, the check that holds machine-specific facts and secrets back, the git history)
- `memory-api.ts` (`/api/memory*`)
- `testing-chat.ts` (the claude CLI stand-ins the agents tests run) with `testing-no.env` (empty on purpose: a stand-in run by Bun reads it instead of the `.env` of its directory).

`space memory` is `src/cli/memory.ts`; Settings › Memory is `src/web/MemorySettings.tsx`.

### src/space/assistant/

The assistant every app page gets (docs/assistant.md) and its choices (docs/assistant.md#choices-and-options):

- `index.ts` (what `src/index.ts` boots from)
- `spec.ts` (the manifest's `assistant:` section and its `i18n` presets; `src/space/manifest/manifest.ts` and the spec-2 release manifest call it)
- `store.ts` (`assistant_choices` in space.db: the pick per app agent)
- `options.ts` (the machines with an agent, their model options, what is in effect and the fallback)
- `api.ts` (`GET /api/assistant/options`, `PUT /api/assistant/choice`, and who may call them)
- `app-routes.ts` (`/_space/assistant*` on the app's own origin: the router's or the package gateway's app, the page's origin, the access layer's login; every call bound to the manifest's agent and tier, forwarded to the agent routes here or the hub's peer routes, and the speech handlers of `src/space/speech/api.ts`) with `app-routes.test.ts` (the trust rules, the binding, the model and machine, speech).
- `page-gate.ts` (who stands behind a request on an app's own origin: the app, its page, a signed-in person; for the assistant and `src/space/talks/page.ts`)
- `direct-session.ts` (signing in on the direct origin: the panel's `/_space/open/:app` ticket, the sessions it becomes, `next` validation, the open entry a viewer at this machine gets; docs/assistant.md#signing-in-on-the-direct-origin) with `direct-session.test.ts` (who may ask, single use, expiry, sign-out, the link rule).

### src/space/auth/

- who may call the Space API, and the built-in sign-in under `SPACE_AUTH=builtin` (docs/auth.md): `index.ts` (what the rest of ai-space imports of the sign-in)
- `store.ts` (bun:sqlite: `auth_owner`, `auth_sessions` by token hash)
- `service.ts` (Argon2id password, init/reset/change, sessions, failed sign-in limits)
- `gate.ts` (route policies `public`/`self`/`app`/`app-read`/`owner`, `composeRoutes`, `gateRoutes`, the session cookie, device credentials as the owner)
- `api.ts` (`/api/auth/*`)
- `operator-token.ts` (`run/operator-token` when no `SPACE_API_TOKEN` is set)
- `caller.ts` (who may call the Space API, in either mode: bearer parsing, constant-time token comparison, `isOperator`, `identify` (operator, the owner's session marked by the gate, or the app behind its `SPACE_APP_TOKEN`), `sameOrigin`, `callerName` (who a request comes from, to compare with an earlier one's: a kept terminal session is its opener's), and `guardBrowserWrites`, which refuses a tokenless write from another site's page across the whole route table (docs/panel.md#trust-boundary); every API module checks tokens through it and imports it directly)
- `manager.ts` (`managerGuard`: the Space's manager and nobody else, for the routes that change what it runs on)
- `hosts.ts` (which `Host` names the Space API answers (IPs, localhost, `SPACE_PANEL_HOST`, `SPACE_DOMAIN`, `SPACE_ALLOWED_HOSTS`): a request for any other name without a credential is a 421, against DNS rebinding (docs/auth.md#host-names))
- `passphrase.ts` (`PassphraseGate`, the constant-time passphrase check with its lockout, and `TicketBook`, the one-time socket tickets: one definition for the terminal and the desktop, each with its own numbers) with `passphrase.test.ts`.

The panel's side is `src/web/Auth.tsx`; the CLI's is `src/cli/auth.ts`.

### src/space/browser/

Agents' browser (docs/browser.md):

- `service.ts` (`BrowserService`: the tasks, who has a page, the person's `Viewer` and its pacing)
- `api.ts` (the routes under `/api/browser`, and at a hub the same for a peer's pages)
- `ego.ts` (finding ego lite, its profiles, one script per task and the loopback socket it calls back on), `bridge.ts` (that script, sent to ego as text)
- `client.ts` (`ClientDoor`: the desktop client's socket and its pages, docs/browser.md#in-the-client), `page.ts` (what a page is, in either browser), `prompt.ts` (whether it is on, and what Space Assistant is told)
- `testing-ego.ts` (a stand-in for `ego-browser`, for the tests of the hand-over)

The person's page is `src/web/public/browser.html` at `/browser#<task>` (`#<peer>/<task>` at a hub); the command is `src/cli/browser.ts`.

### src/space/bus/

Events and calls between apps (docs/events.md):

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (data model, limits)
- `spec.ts` (the `events:` and `provides:` manifest sections; `consumes` with `task:` becomes a trigger)
- `store.ts` (bun:sqlite: deliveries, calls, external consumers)
- `bus.ts` (engine: one delivery per matching subscription, http worker with retries, stream push and ack, calls forwarded to the provider)
- `consumers.ts` (external consumers: operator-made credentials stored as hashes, subscriptions, the call allowlist with body filters, revoke and rotate)
- `prompt.ts` (the catalogue as a system-prompt section for agents)
- `api.ts` (HTTP routes, the SSE stream, calls forwarded to a peer, `capabilityCaller`: one capability call here or on a peer, as the speech layer makes them)
- `builtin.ts` (ai-space's own bus entry `space`: its events and the in-process capture target `space/order`)
- `bus.model.test.ts` checks the bus against a reference model: seeded sequences of syncs, consumers, events, prunes, stream connects and acks, retries, http answers and clock steps, compared after every step (`SPACE_TEST_SEEDS=N` explores N seeds).

### src/space/chat/

Conversations for apps' pages:

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (threads, messages, attachments, caps)
- `store.ts` (bun:sqlite)
- `spec.ts` (validation)
- `prompt.ts` (the thread as one prompt)
- `service.ts` (attachments on disk, one turn through the model service)
- `api.ts` (HTTP routes and the event stream)
- `kept.ts` (an app's earlier chats, for the owner to read in the panel)
- `import.ts` (an app's own chats).

The widget apps embed is `src/web/chat-widget/` (vanilla TS, bundled at boot by `build.ts`).

Design notes in `docs/chat.md`.

### src/space/checks/

The `checks:` manifest section (`spec.ts`): the day's work an inspection page shows as done, pending, late or off, never as a fault; `GET /api/checks` in `src/space/panel/api.ts` lists them.

Contract in `docs/app-spec.md#checks`.

### src/space/components/

Components agents make (docs/dashboards.md#components):

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (the wire shape, and the `[[show …]]` line; shared with the shell)
- `store.ts` (bun:sqlite: `components` with the state, `component_versions`, the last twenty)
- `service.ts` (what may be stored, the size limits, who may change one)
- `frame.ts` (the sandboxed frame: its Content-Security-Policy, the page around the component, `window.space`)
- `bridge.ts` (the messages between the frame and the page, and the look in the frame's address; pure)
- `api.ts` (`/api/components*`).

### src/space/conversations/

The person's conversations as one list: chat sessions, Orders topics and Develop sessions of this machine, and the peers':

- `types.ts` (the wire shapes, shared with the shell)
- `store.ts` (the `conversations` table in `space.db` beside the three stores: ids, the backfill, which session belongs to which record)
- `service.ts` (the list, its changes written where they belong, the runs followed, the watch) with `service.test.ts` (the record over the real stores, and the routes)
- `names.ts` (a chat's title by a model once its first turn ended, and the older ones after a start)
- `open.ts` (what someone looks at now) and `notices.ts` (the notification of a conversation that waits or ended, docs/notify.md#conversations) with `notices.test.ts`
- `peers.ts` (the other machines' lists on a timer, kept while one is away, an older peer read agent by agent) with `peers.test.ts`
- `api.ts` (`/api/conversations*`, `/api/peer/conversations*`)
- `opening.ts` (a conversation's transcript by its id alone, for a page that opens on it) with `opening.test.ts`

Design notes in `docs/unified-shell.md`.

### src/space/dashboards/

Dashboards and the rail (docs/dashboards.md):

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (the wire shapes, the refs and their default sizes, the news; shared with the shell and the command)
- `store.ts` (bun:sqlite: `dashboards`, `dashboard_rail`)
- `seed.ts` (the first dashboards from the panel's screens; the apps and widgets a card can show)
- `service.ts` (the checks on cards, a change made on an older copy refused, what a deleted thing leaves)
- `caller.ts` (the owner or a turn's run token, for these routes, the components' and the made widgets')
- `api.ts` (`/api/dashboards*`, the news stream).

### src/space/deploy/

The `deploy:` manifest section (`spec.ts`: install, check and build commands) and the host side of `space app deploy` (`deploy.ts`: check out a revision into the app directory, run the commands, put the previous tree back on a failure).

Contract in `docs/app-spec.md#deploy`.

### src/space/desktop/

Another machine's screen in the panel (docs/desktop.md):

- `index.ts` (what the rest of ai-space imports)
- `config.ts` (`SPACE_DESKTOP_*`)
- `helper.ts` (the host probe and the host helper's record stream)
- `linux_helper.py` (the system Python's helper on Linux: the xdg-desktop-portal RemoteDesktop session, or with `--source mutter` Mutter's own session on the virtual screen, a GStreamer pipeline with H.264 and JPEG branches and a hold valve, input through the same session)
- `linux_rules.py` (the Linux helper's decisions without GStreamer or D-Bus: when a frame goes to the encoder and when the newest one goes again, Caps Lock set to a state, the size of an X11 screen) with `linux-rules.test.ts`, and `linux_x11.py` (input on an X11 screen through XTEST, and the part of it the monitors show), its key and area choices tested there too
- `linux_ax.py` (Live Desk's accessibility tree over AT-SPI for `linux_helper.py`'s `ax` command: the walk, refs, act, the focused element, on a worker thread of its own) with `linux-ax.test.ts` (fake accessibles)
- `macos_helper.swift` (the helper on macOS: ScreenCaptureKit, VideoToolbox H.264 as Annex B, JPEG, CGEvent input, its own permissions by disclaiming its parent, displays and windows as sources, `--probe`, `--test-pattern`) with `macos.ts` (compiled with `swiftc` on first use into the signed app bundle `<workspace>/run/desktop/AI Space Screen.app`, the permission probe)
- `macos.test.ts`, `protocol.ts` (the socket's frame header and messages, shared with the viewer)
- `service.ts` (sessions, cap, idle, tickets and passphrase through `auth/passphrase.ts` as the terminal, pacing by the viewer's acknowledgements, the screen unlocked for a session and locked again after, the sources a viewer may pick)
- `rate.ts` (the viewer's quality presets under the host's limits, the bitrate adapted to the path) with `rate.test.ts`, `screen-lock.ts` (the host's screen lock through `loginctl`) with `screen-lock.test.ts`, `virtual.ts` (the headless GNOME Shell unit behind `SPACE_DESKTOP_VIRTUAL`, started on demand) with `virtual.test.ts`, `store.ts` (audit rows in `space.db`)
- `api.ts` (routes and the bridge to a peer's desktop; the socket uses the terminal's `websocket` handler)
- `udp.ts` (the UDP path of a session, docs/desktop.md#the-udp-path: a WebRTC data channel the viewer opens to this host, werift's, carrying the frames in chunks and the acknowledgements back; the socket stays the signalling, the input and the fallback)
- `desktop.test.ts` (the service and routes, with `fake_helper.ts`, the helper's stand-in, and a fake screen lock).

### src/space/develop/

The Develop page's server side (docs/develop.md):

- `index.ts` (what the rest of ai-space imports)
- `store.ts` (`develop_projects`, `develop_sessions` in `space.db`)
- `handin.ts` and `handin-api.ts` (commit, push and create a pull request, the person's only); `testing-handin.ts` (their tests' repositories)
- `service.ts` (projects, sessions on the checkout or a new worktree, a Developer turn's directory for the chat route, each session's state and unread from the Developer's runs)
- `paths.ts` (the project-limited path check `inside` for the parts that read files, and the directory picker's `listDirs`, the one place the page looks outside its projects)
- `prompt.ts` (the Developer's prompt, `space/developer`)
- `api.ts` (routes under `/api/develop/*`, the owner's only)
- `develop.test.ts` (real directories and git repositories, the chat route with a stand-in Claude Code)
- `cli.ts` (chat or CLI: a session opened in its runtime's own CLI through the terminal and back, `develop_cli`), `cli-launch.ts` (the 0600 launcher that carries the runtime's environment), `cli-api.ts` (Back to chat), `testing-cli.ts` (a stand-in interactive CLI), `cli.test.ts`
- `rewind.ts` (restore points under `refs/space/develop/<session>/…`: listing, the plan, the restore, undo points, caps; which snapshot each person message started)
- `rewind-service.ts` (`develop_rewinds`, the conversation's fork point, rewind, undo and restore for a session, refused while a turn runs)
- `rewind-api.ts` (`/api/develop/sessions/:id/rewind*`, `/restore`, `/snapshots/prune`)
- `rewind.test.ts` (real temporary repositories: every kind of file, undo byte for byte, the refusals, the caps, the routes)
- `snapshots.ts` (the files before each turn, docs/develop.md#turn-snapshots: the whole working tree as a commit on no branch under `refs/space/develop/<session>/<n>`, what "this turn" reads and a rewind restores)
- `status.ts` (usage and status of the sessions, docs/develop.md#usage-and-status: a ledger row per Developer turn, each session's totals, state and why it cannot go on, the limit windows, the notification when a session needs the person) with `usage.ts` (what a turn's runtime reported of its usage and limits, read from the run's lines; pure)
- `turn-log.ts` (each turn as the Server saw it end: its run, times, ending and usage, placed on the transcript's turns) and `transcript.ts` (a session's history as the page draws it: Claude Code's own transcript lines, clipped); `fixtures/` (recorded steer lines for `turn-log.test.ts`)
- `inbox.ts` (a session as a notification's reply target: a reply is a message in it, its approvals and questions answered from the thread)
- `commands.ts` (the project's own skills for the composer's `/` list, read safely) `files-search.ts` (the composer's `@` file search: the session's files, ranked, kept a few seconds; and Files' search in their lines) and `branches.ts` (New session's Start from: the repository's branches, and a pull request's head branch through `gh`)
- `panels.ts` (the server side of the panels, docs/develop.md#panels: changes in three scopes with comments, files, the pull request, the snapshot before each turn; what goes to the agent as one message) with `panels-api.ts` (their routes under `/api/develop/sessions/:id/…`), `changes.ts` (the diff in the `uncommitted`, `base` and `turn` scopes), `comments.ts` (`develop_comments`: the person's drafts on the diff, sent together as one message) and `files.ts` (the Files tab, read-only: a directory level, a file's text or picture, nothing outside the directory and never `.git`)
- `preview.ts` (the Preview tab's Server side, docs/develop.md#preview: the address per session, the app a session is the source of, the frame's tokens, whether a page lets itself be framed) with `preview-api.ts` (its routes and the public token check), `preview-rules.ts` (the addresses it may show, the frame headers, a picked element made safe; pure, shared with the panel), `preview-protocol.ts` (the `postMessage` words between the tab and the page in its frame; bundled by the Fix this script and the panel) and `preview-native.ts` (the same tab inside the desktop client: the calls and events between the panel and the client)

### src/space/feedback/

The Fix this (随手改) button on app pages and the Fix Engineer (docs/feedback.md; the code keeps the earlier name, feedback):

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (settings, states, limits)
- `client.ts` (the client from the `User-Agent`)
- `context.ts` (the page's context cleaned: redaction, URLs, element HTML, pictures)
- `store.ts` (bun:sqlite: `feedback_settings`, `feedback`)
- `prompt.ts` (the task's plan, the engineer's message and standing rules, its `RESULT:` line)
- `todo.ts` (ai-todo's capabilities here or on a peer)
- `fixer.ts` (`space/ui-fixer` started through the chat route here or a peer's)
- `deploy.ts` (a fix pushed from another machine, pulled and deployed here)
- `orders.ts` (a fix run here as an order for the Fix Engineer, docs/feedback.md#through-orders: the Orders page shows and keeps its topic)
- `peers.ts` (apps that run on a peer, docs/feedback.md#apps-on-a-peer: the hub's settings sent to each peer, their apps' state and feedback read back)
- `service.ts` (submit, queue, one run per app, reports)
- `api.ts` (`/_space/feedback*` with the router's `X-Space-App`, `/api/panel/feedback*`).

The card is `src/web/feedback-widget/` (vanilla TS in a closed shadow root, bundled at boot by `build.ts`); its button is the shared dock, `src/web/dock/`; the panel's section is `src/web/FeedbackSettings.tsx`.

### src/space/gateway/

The built-in model gateway (docs/model-gateway.md), between the model providers and what calls them:

- the model service for an app's call that names a gateway model (no runtime), the speech service, Claude Code with `gateway: space`, and Live Desk's realtime socket (handed out, not forwarded: `ModelGateway.realtime`); passthrough only (no protocol translation): `index.ts` (what the rest of ai-space imports)
- `types.ts` (providers, groups, the trace, `GatewayLink`)
- `config.ts` (`gateway.yaml`, the vendor presets, `tiers:` and its text edit)
- `tokens.ts` (the tokens ai-space issues per process or call)
- `trace.ts` (per run token: what answered, what was tried, usage, the group member a run keeps)
- `forward.ts` (headers each way, usage read beside an SSE stream)
- `service.ts` (`ModelGateway`: candidate order, failover before the first byte, rests)
- `api.ts` (`/api/model-gateway/v1/*`, loopback and issued tokens only)
- `settings.ts` (Settings → Model gateway's operator routes: providers, keys, the model lists, the test, groups, tiers, runtimes; hot reload)
- `edit.ts` (comment-keeping edits of `gateway.yaml`; where the page's keys go in `.env`, written through `src/space/env-file.ts`)
- `vendors.ts` (each vendor's documented model list, its fallback ids, the test request, key redaction)
- `kinds.ts` (model kinds text/asr/tts/image/realtime, the vendors' documented ids and voices, what a preset lacks, the OpenAI-style bases offered)
- `speech-edit.ts` (the Speech group's comment-keeping edit of `providers.yaml`)
- `settings-media.ts` (the Speech and Image groups' routes and tests), its prices come from `src/space/prices/` (above).

Not the package gateway (`src/space/packages/gateway.ts`) and not the Space Router.

### src/space/harness/

ai-space's own agent harness (docs/harness.md): the loop that asks a model, runs the tools it calls and goes on until the work is done. The runtime that starts it is `src/space/runtimes/space-harness.ts`.

The conversation:

- `types.ts` (the contracts the parts hand each other)
- `assemble.ts` (one process's parts put together), `settings.ts` (the person's and the project's settings, and which project is trusted with what)
- `engine.ts` (one conversation: its turns and what waits for the next, cards, subagent runs, `/compact`, `/btw`, `/status`) with `process.test.ts` (the real command over Claude Code's live protocol)
- `loop.ts` (one turn: the model, its tool calls, the next step; a conversation, a side question and every subagent run on it)
- `model.ts` (Anthropic Messages over SSE: retries, errors by kind, a model's limits)
- `wire.ts` (what the two below share: the events they give, what goes back sealed, what a vendor refused), `responses-wire.ts` and `chat-wire.ts` (OpenAI Responses and Chat Completions; docs/harness.md#openais-apis)
- `cost.ts` (tokens and money of the process, by model)
- `protocol.ts` (Claude Code's `stream-json`, the lines read and written)
- `session.ts` (conversations on disk: append-only, resumed, forked, rewound; `repair` makes a history the API takes)
- `compact.ts` (when a conversation is too long, and the summary that takes the place of its earlier part), `fit.ts` (keeps a conversation within the model's window)

What the model is told:

- `prompt.ts` (the system prompt, the same to the byte for a whole conversation)
- `reminders.ts` (short words in the messages when something changed)
- `instructions.ts` (AGENTS.md and CLAUDE.md with their imports), `skills.ts` (skills and `/name`), `memory.ts` (facts kept between conversations)

What a tool call may do:

- `permissions.ts` (the modes and the rules, in Claude Code's syntax), `hooks.ts` (the person's own commands around a call and a turn's end)
- `command.ts` (what a shell command does, read without running it), `real-path.ts` (where a path really leads), `shell-path.ts` (the file a path in a command means, also in Git Bash's names), `secrets.ts` (the files with keys or tokens and the Server's ports, which commands are kept from)
- `sandbox.ts` (Seatbelt on macOS, bubblewrap on Linux)
- `process-group.ts` (a program and all it starts, ended as one), `windows.ts` (job objects and start times, which Windows has in place of process groups and `ps`)
- `files.ts` (what the file tools share: paths, what the agent has seen of a file, whole writes), `walk.ts` (a directory's files without the ignored ones), `output.ts` (long output cut, the whole kept in a file), `html-text.ts` (a page as text)

Tools of others: `mcp.ts` (MCP servers over stdio and HTTP).

Several agents:

- `agents.ts` (subagents: their kinds, tools and results), `agent-session.ts` (a subagent's messages as a session in memory), `jobs.ts` (work that goes on after its call), `worktree.ts` (a git worktree for one of them)
- `mail.ts` (sessions that find each other and send messages), `swarm.ts` (a swarm's board in SQLite)

Tests ask no model: `testing-model.ts` answers from a script, `testing-server.ts` does so over HTTP, `testing-context.ts` is a tool's surroundings, `testing-team.ts` an agent with subagents, `testing-mcp.ts` an MCP server.

### src/space/harness/tools/

The harness's tools, one file each; the model reads their descriptions, so a change of words there is a change of behaviour (docs/harness.md#the-eval):

- `define.ts` (a tool from one description of its parameters: the schema, and the check and repair of what a model sends)
- `index.ts` (the tools every agent starts from)
- `read.ts`, `write.ts`, `edit.ts`, `glob.ts`, `grep.ts` (files), `bash.ts` (commands, also in the background), `web-fetch.ts` (a page as text), `screenshot.ts` (a page as pictures) with `chrome.ts` (the browser it starts)
- `plan.ts` (`TodoWrite`, `ExitPlanMode`), `ask.ts` (`AskUserQuestion`)
- `team.ts` (the tools for working with others, together): `agent.ts` (`Agent`), `sessions.ts` (child sessions and messages), `swarm.ts` (`Swarm`, `Board`).

### src/space/hooks/

Webhooks, signed requests from outside that become events (docs/hooks.md), with `hooks.test.ts` (every refusal and the good paths, over HTTP):

- `types.ts` (the shapes the API answers, shared with the page and the command)
- `signature.ts` (the two forms, Standard Webhooks and GitHub's: a new secret, the check)
- `store.ts` (hooks, deliveries and the ids already taken, in `space.db`)
- `service.ts` (`HooksService`: create, rotate, remove; the order of checks; the event)
- `api.ts` (`/hooks/:id` for senders, `/api/hooks` for the manager)

### src/space/interface/

The shell's look, layout and parts (docs/interface.md):

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (the document, its bounds and defaults, the wire shapes; shared with the shell and the command)
- `palette.ts` (four colours to a scheme, and whether it can be read; pure, for the Server and the shell)
- `themes.ts` (the ids of the panel's presets)
- `check.ts` (every field's check: strict for a change, lenient for the stored document)
- `store.ts` (bun:sqlite: `interface`, `interface_changes`, the last twenty)
- `service.ts` (a change with the rail in one transaction, undo, the defaults, what a deleted component or dashboard leaves) with `interface.test.ts`
- `api.ts` (`/api/interface`, `/api/interface/undo`).

### src/space/livedesk/

Live Desk (docs/livedesk.md): one realtime model that hears the person, watches this machine's screen, speaks and acts on it, all at once:

- `types.ts` (the contract between the parts: the realtime session, `DeskHost`, the tools, the client socket's messages, `LivedeskStatus`)
- `index.ts` (what the Server boots: `createLivedesk`, the dry run behind `SPACE_LIVEDESK_FAKE`)
- `config.ts` (`SPACE_LIVEDESK_*`, the built-in deny list), `prompt.ts` (the model's system prompt)
- `model.ts` (the realtime model from the gateway and its adapter, and which voice a session gets), `gemini.ts` (the Gemini Live adapter), `cascade.ts` (the cascade adapter: speech recognition through a live session per utterance, else the whole utterance, a chat model through the gateway, speech synthesis; docs/livedesk.md#cascade) with `vad.ts` (its energy endpointer)
- `host.ts` (`DeskHost` over the desktop helper: the frame gate, `snap`, `ax`, `watchInput`, input; the helpers' side is `src/space/desktop/macos_helper.swift`, `linux_helper.py` and `linux_ax.py`)
- `session.ts` (one session: the event loop that never awaits a tool, interrupts, pauses, confirms answered by key or aloud, the held screenshot and its settle, the nudge, the ledger row; the person's input pauses foreground work only), `queue.ts` (the serial and background lanes), `trace.ts` (a session's structured trace, in memory and with `SPACE_LIVEDESK_TRACE=1` in a file), `evidence.ts` (whether the screen changed after each action: the small pictures compared, the settle, the repeat guard)
- `api.ts` (`GET /api/livedesk/status`, `WS /api/livedesk/live`, one session at a time, local only; the ledger row, `delegate` through the model service)
- `operator.ts` (the Operator: the model that does a task step by step through the session's tools, one picture a step, of the target window alone when there is one; its model through the built-in gateway)
- `tools/` (`open_app` with the session's target app in `open.ts`, `desk` in `desk.ts` (system-level actions the person asked for), `computer` (in the background by pid unless foreground is allowed, a click down the delivery ladder), `ui_snapshot`/`ui_act`, `screenshot`, `note`/`clear_notes`, `confirm`, `delegate`; `guard.ts` the deny list and the password-field checks)
- `fake_model.ts`, `fake_host.ts` (the dry run's scripted model and recording desk, also the tests' stand-ins), with a test beside each file.

The client's side is in `desktop/electron/` (docs/electron-desktop.md#live-desk): `desktop/electron/src/main/features/livedesk.ts`, `desktop/electron/src/main/livedesk.ts`, `desktop/electron/src/main/livedesk-overlay.ts`, `desktop/electron/src/renderer/livedesk/` and `desktop/electron/src/shared/livedesk.ts` with `livedesk-view.ts` and `livedesk-audio.ts`.

### src/space/logs/

An app's log through the operator's command template (`SPACE_SERVICE_LOGS`, `journalctl` by default) until ai-space collects logs itself: `logs.ts` (template, the shell wrapper that forwards the kill, line reader), `own-log.ts` (ai-space's own `logs/space.log` on macOS and Windows: kept under 10 MiB, and read with the generation before), `api.ts` (`GET /api/apps/:app/logs`, text or SSE follow), `index.ts` (what the rest of ai-space imports).

Design in `docs/cli.md`.

### src/space/made-widgets/

Widgets agents make (docs/dashboards.md#made-widgets):

- `index.ts` (what `src/index.ts` imports)
- `types.ts` (the wire shape and the ids; no server imports, so the CLI and the peers read it too)
- `payload.ts` (what the content may hold, refused by field; its links, its checks, the list derived from its blocks)
- `store.ts` (bun:sqlite: `made_widgets`, the ticks beside the content)
- `service.ts` (who may change one, the ticks, one as `GET /api/widgets` shows it)
- `api.ts` (`/api/made-widgets*`).

### src/space/manifest/

An app's `space.yaml` (docs/app-spec.md): `manifest.ts` (the `Manifest` type every service reads, `loadManifest`, and the spec-1 parser: identity, `service:`, `agents:`, `widgets:`, `i18n:`, `tasks:`; each service's own section is parsed by its `spec.ts`, such as `bus/spec.ts`, `checks/spec.ts`, `src/space/deploy/spec.ts`, and a task's schedule and triggers by `scheduler/schedule.ts` and `scheduler/events.ts`) with `manifest.test.ts`.

A spec-2 manifest, a package's, is validated by `packages/manifest.ts`.

### src/space/mesh/

The private network (docs/mesh.md):

- `status.ts` (the local Tailscale client's `status --json` through `SPACE_MESH_CLI` and `SPACE_MESH_SOCKET`, read at most every 10 s and never throwing; `parseStatus`, each peer's path direct, relay or idle; `isMeshHost`, an address or MagicDNS name the client reports for another node and nothing wider)
- `api.ts` (`GET /api/mesh`: the status and which outgoing connections ride the mesh, operator only)
- `listener.ts` (the second listener under `SPACE_MESH=1`: this node's mesh IPv4 address and the Space's port, `/healthz` and `/api/connections/channel` only, reopened when the address changes, a failed bind on a userspace client logged once)
- `link.ts` (`linkOf`/`createLinkOf`: how a peer is reached, `mesh-direct`, `mesh-relay` or `hub`, and nothing claimed where it is not known, such as an incoming connection)
- `testing.ts` (a status fixture for tests).

`space mesh status` is `src/cli/mesh.ts`; Settings › Status shows the nodes.

### src/space/messengers/

Talking to an agent from a chat app, Feishu first (docs/messengers.md), with `messengers.test.ts` (who is heard, levels, approvals, restarts, over the real chat route), `feishu.test.ts` and `text.test.ts`:

- `types.ts` (the `Messenger` interface a platform implements, and the shapes the API answers)
- `store.ts` (people, their messages while they are worked on, what was ignored, in `space.db`)
- `service.ts` (`MessengerService`: who is heard, binding, turns, answers, approvals; nothing of a platform)
- `text.ts` (the line above a message, the commands and codes, splitting an answer, what ai-space says itself)
- `settings.ts` (Feishu's app id and secret in the workspace's `.env`)
- `api.ts` (`/api/messengers`, for the manager)
- `feishu.ts` (events read as messages, Markdown sent), `feishu-socket.ts` (the long connection), `feishu-frame.ts` (its frames)
- `testing-feishu.ts` (a stand-in Feishu for the tests)

### src/space/model/

Model calls for apps and agent tasks:

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (data model)
- `spec.ts` (request validation)
- `images.ts` (the pictures an app sends with a call: base64 inside the request, never a URL to fetch, written to a directory of the call's own and handed to the runtime as files)
- `store.ts` (bun:sqlite ledger and sums)
- `report.ts` (the usage report and a hub's merge of its peers')
- `peer-runs.ts` (calls another space forwarded under a ref: kept through a dropped link and attached to again)
- `service.ts` (model resolution: a runtime's model, or a model gateway model called directly with no runtime; concurrency cap, the fallback chain and its trace, recording)
- `failure.ts` (a failed call's cause and how long its cell rests)
- `budgets.ts` (daily budgets per app and for the Space: their table, the local day in a budget's zone, today's use from the ledger, the check before a call) with `budgets-api.ts` (their routes)
- `api.ts` (HTTP routes)
- `tasks.ts` (scheduler hook for agent runs)
- `import.ts` (an app's own history)
- `preferences.ts` (the space's default model)
- `unchosen.ts` (what stands in where nobody chose: a runtime that is signed in, and the runtimes.yaml of a workspace without one)
- `health.ts` (the status table's cells: token-free sign-in and version probes, rests by cause from call errors, each cell's last credit, quota or rate limit, the agent CLIs found on each machine, which choices that leaves)
- `machines.ts` (the table across machines and peers, which cells are used)
- `inventory.ts` (the agent CLIs by machine: `/api/model/inventory`, re-probing, the route that adds a CLI found here to `runtimes.yaml`; the text edits are `src/space/runtimes/edit.ts`)
- `readiness.ts` (whether a conversation gets an answer on a machine: `/api/model/readiness`, read by the start page and sent in a peer's snapshot)
- `app-models.ts` (the manifest's `model:` section, per-app and per-tag panel overrides, the layer order a call without a model resolves through)
- `space-call.ts` (the Space's own one-shot call: as the app `space`, the Space's budget checked first only when the caller asks)
- `vendor-image.ts` (the only URL fetch: a picture a vendor answered as a link through the built-in gateway, https and public addresses only, pinned, capped).

Design notes in `docs/model.md`.

### src/space/notify/

Chat notifications:

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (data model)
- `channels.ts` (`SPACE_NOTIFY_*` URLs, per-kind limits and `_APPS` grants)
- `forms.ts` (what `space setup` asks for each kind and the channel URL it builds from the answers)
- `render.ts` (text composition, escaping, splitting)
- `transports.ts` (one sender per chat app)
- `spec.ts` (`notify:` manifest section and request validation)
- `store.ts` (bun:sqlite)
- `engine.ts` (outbox, workers, retries, dedup, caps)
- `api.ts` (HTTP routes)
- `tasks.ts` (scheduler hook)
- `inbox.ts` (the panel's inbox: threads by app and key, read and done state, apps set to alerts only, what was sent from a thread)
- `reply.ts` (a notification's reply target and actions, their checks, the port a kind of target is handed to; docs/notify.md#replying-from-the-inbox)
- `turn.ts` (the words of a conversation's notification, Develop's and any other's)
- `testing.ts` (scripted fetch for tests).

Design notes in `docs/notify.md`.

### src/space/ops/

The watch over this Space (docs/ops.md), each file with its test:

- `types.ts` (a problem, a machine's view, the settings: what the route answers and a peer's snapshot carries; pure, shared with the panel)
- `host.ts` (CPU, load, memory and the data disk of this machine)
- `samples.ts` (what one scan says about a service, a task, a backup, a host figure, a peer; pure)
- `inspections.ts` (an app's `checks:` read and judged: done, pending, late, off, unknown)
- `store.ts` (space.db: problems, marks, settings, news passed on)
- `watch.ts` (the scan every five minutes: counts, opens and closes problems, notifies, passes on the news of peers without a channel)
- `api.ts` (`/api/ops`)
- `prompt.ts` (the Operator's and the Platform Engineer's prompts and tools)
- `index.ts` (what `src/index.ts` wires).

`space ops` is `src/cli/ops.ts`; Settings › Status shows it (`src/web/OpsStatus.tsx`).

### src/space/orders/

Orders for the built-in Director and the command desk (docs/orders.md, phases 1, 2 and 4, phase 3's import, and the command desk as built):

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (data model, limits, picture sniffing)
- `store.ts` (bun:sqlite: `order_topics` with each topic's lead, mode and effort, `orders` with the queue flag, the screenshot files, the settings in `panel_kv`, import keys, `order_transcripts`)
- `schedules.ts` (`order_schedules`: scheduled orders, their strict schedule checks, a run's topic title, the proposal's prompt and answer)
- `sort.ts` (the topic decision: prompt, answer, fallback)
- `goals.ts` (a topic's goal, docs/orders.md#goals: `order_goals` and `order_goal_checks`, the check's prompt and verdict, the loop that starts a round, its restart)
- `prompt.ts` (`space/director`'s prompt with the team's roster and delegation, `space/engineer`'s prompt, an order's turn message, a member lead's plain one)
- `status.ts` (the reply's status line, a last line that asks)
- `service.ts` (submit, sorting, a topic's lead, turns through the chat route with plan mode and effort, steering and the queue, state, events, notification)
- `scheduled-orders.ts` (scheduled orders' service side: their routes' checks, the ticker that gives a due order through `service.ts`, the proposal call)
- `groups.ts` (a group, docs/orders.md#groups: the person and several members in one chat, `@` mentions, one member's turn at a time, hand-overs and their bound) with `group-store.ts` (`order_group_members`, `order_group_messages`; the group itself is an `order_topics` row)
- `inbox.ts` (a topic as an inbox reply target: a reply is an order in it, its approvals and questions answered from the thread)
- `import.ts` (`space orders import decree|hive`: the old path's history from a copy of the apps' db, only added)
- `issues.ts` (a GitHub issue's reference, `gh` as the platform runs it and its states, the order's text with the issue fenced as quoted material), `issue-watch.ts` (a topic from an issue, the watcher of labelled issues, `order_issue_watches` and `order_issue_seen`), `issues-api.ts` (`/api/orders/from-issue`, `/api/orders/issues*`)
- `api.ts` (`/api/orders*` with `/api/orders/schedules*`, the capture handler).

### src/space/packages/

Application packages:

- `contract.ts` (format, inventory, target and identity)
- `manifest.ts` (spec-2 validation, `counterparts:` included)
- `archive.ts` (bounded regular-file USTAR)
- `pack.ts` (file selection, digests, signatures and inspection)
- `store.ts` (Space identity and install journal)
- `install.ts` (staged file publication and recovery; the receipt keeps a verified signature's publisher key id)
- `api.ts` (operator-only uploads and operation lookup)
- `runtime.ts` (static serving, leased on-demand processes and background restarts, the owner's start/stop/restart and mode per app)
- `host-env.ts` (what an app's process gets of the Space's own environment: home, language, proxy, certificates; never its secrets)
- `standalone.ts` (an app the owner runs on its own: one systemd user unit or LaunchAgent per app, named after the app and the Space)
- `connections.ts` (local directional grants: apps, peer scopes, full trust, the same-app switch, the alias; an outgoing one's access-layer headers by variable)
- `channel.ts` (bounded duplex request streams: separate opened/accepted budgets, a per-consumer cap, per-stream refusals, the protocol version)
- `links.ts` (peer-initiated authenticated connections, the version check, which streams a revoked grant or scope ends)
- `gateway.ts` (isolated local/remote app origins)
- `frame.ts` (an app in a frame of the panel: who may embed it, its session's cookie, the headers and the gateway's own pages) with `frame-protocol.ts` (what those pages tell the shell)
- `service.ts` (service tokens and counterparts, docs/cross-machine.md: the owner's `service` operation and per-request token check with `X-Space-Caller-*`, the asking side's `/api/app/counterparts`, `/api/service-tokens` and `/api/service/:connection/:app/*` forwarded over the channel, the `space/counterparts.changed` event)
- `socket.ts` (bounded WebSocket framing; a socket handler driven by a framed stream and a client socket over one, for sockets that cross a channel)
- `tasks.ts` (owner-local task leases and dynamic HTTP targets)
- `lifecycle.ts` (journaled upgrades, retained code rollback and data-preserving removal)
- `panel.ts` (browser management and local/remote catalogues) with `catalogue.ts` (another Space's catalogue of shared apps read and checked, the peer scopes it grants, the counterparts it lists, a package's icon as it travels)
- `release.ts` (a source checkout's `build:` run in a scratch copy and packed into the bundle and source packages)
- `app-catalog.ts` (the app catalog: fetching and caching `catalog.json`, package and source installs and upgrades, owner-confirmed publishers, `/api/app-catalog/*`) with `app-catalog-format.ts` (the `catalog.json` and `downloads.json` documents: their types and strict checks; pure)
- `studio.ts` (apps made and changed inside ai-space, docs/app-studio.md: a source in `<workspace>/app-src/<app>/` from the package template, packed and installed or upgraded through the package installer and lifecycle, `/api/studio/*`; `src/cli/app-studio.ts` is `space app create` and `space app build`)
- `source-copy.ts` (the editable copy of an installed app's source in `app-src/`, its record of what was copied, and what a new release may replace)
- `catalog-sources.ts` (`SPACE_APP_CATALOG`)
- `publishers.ts` with `publishers.json` (the publisher keys ai-space trusts).

Design and implementation boundary in `docs/app-packages.md`; the catalog in `docs/app-catalog.md`.

### src/space/pages/

W-Pages built in (docs/pages.md), moved from the wpages app:

- `index.ts` (`Pages`: config, store, the conversation, the routes, the pages listener on 127.0.0.1)
- `config.ts` (`SPACE_PAGES_*`, the listener's port, addresses), `errors.ts` (error codes and their text)
- `store.ts` (bun:sqlite on space.db: `pages_sites`, `pages_versions`, `pages_objects`, `pages_threads`, `pages_messages`, `pages_bindings`; the sessions pinned against retention), `objects.ts` (content-addressed files in `data/pages/objects/`), `left-out.ts` (the hidden files and secrets a publish leaves out), `zip.ts`
- `sites.ts` (the listener's handler: path and subdomain mode, secret links, SPA, caching), `shell.ts` (a kind's public page), `overlay.ts` (the preview's selection overlay)
- `chat.ts` (a message about a page: continue the conversation that published it, else `space/page-editor`; streaming, resume after a restart), `prompt.ts` (the messages and the editor's prompt and tools), `agents.ts` (the agents' routes in process, as the owner), `origin.ts` (who published a version)
- `api.ts` (`/api/pages/*`, one file of a preview), `preview.ts` (the preview's addresses and their signature), `sandbox.ts` (what a previewed page may do, for the preview's policy and the view's frames), `peers.ts` (other machines' pages on a hub: both sides of the preview, the machines), `export.ts` (a version's files into a folder), `import.ts` (`space pages import wpages`), `import-boards.ts` (`space pages import whiteboard`)
- `kinds/` (one folder per kind: page, design, slides, docs, sheets, data, whiteboard, design-system, motion: checks, view data, public page; the whiteboard also has `edit.ts`, the edits a hand makes, and `from-app.ts`, a board of the Whiteboard app)
- `testing.ts` (helpers for the tests, the kinds' included: a store in memory).

### src/space/panel/

The panel's server side:

- `index.ts` (what the rest of ai-space imports)
- `registry.ts` (registered manifests)
- `layout.ts` (order, hidden set, widget sizes and screens in `space.db`)
- `icons.ts` (icon packs: the panel's own icons over the manifests', under `<workspace>/icons/`) with `builtin-icons.ts` (the built-in tiles' default icons, which a pack's `space/<name>` replaces; pure, shared with the panel)
- `health.ts` (service probe)
- `widgets.ts` (widget feed and cache)
- `mood.ts` (the Space's own mood for the built-in pets: `/api/pets/mood`)
- `agent-states.ts` (each agent's working or waiting state in it, for the tiles' rings)
- `blocks.ts` (the widget blocks contract: types and validation)
- `view.ts` (API shapes)
- `links.ts` (manifest-only apps)
- `uninstall.ts` (an app uninstalled from the panel: its service stopped, its directory unlinked, moved to `<workspace>/trash/` or left where it is, never its code or data deleted)
- `api.ts` (HTTP routes).

Design notes in `docs/panel.md`.

### src/space/peers/

- one panel over several machines, a peer reached over a package connection or, the older way, `SPACE_PEER_*`: `index.ts` (what the rest of ai-space imports)
- `config.ts` (`SPACE_PEER_*`; a connection peer's config names its connection)
- `client.ts` (snapshot refresh, forwarding, sockets: over HTTPS with the token or as `peer` operations on the connection's channel)
- `store.ts` (last snapshot in `space.db`)
- `merge.ts` (peer views with the `<peer>/` prefix)
- `model.ts` (a peer's runtimes as adapters: answers and pictures forwarded to `/api/peer/model/*`)
- `ledgers.ts` (the peers' model ledgers for the hub's usage page)
- `hub.ts` (every peer; connection peers attached and detached, a legacy one taken off by a migration)
- `connection-peers.ts` (which connections are peers here, under which name, and why the others are not)
- `serve.ts` (this space as a peer: `/api/peer/*` handlers, including the GET and WebSocket proxy to a local app's own `/api/*`, behind the token over HTTPS)
- `connection-serve.ts` (the same handlers answering a connection's `peer` operation under its scopes)
- `sent.ts` (a message to a peer taken once by its `requestId`, whatever the peer's age; docs/peers.md#a-message-to-a-peer)
- `scopes.ts` (every `/api/peer/*` route with its one scope, and the legacy-only ones no connection reaches)
- `delegates.ts` (which peers this Space may run delegates on, and what is missing: docs/orders.md#on-another-machine)
- `rename.ts` (renaming a peer, docs/peers.md#renaming-a-peer: its `.env` lines and every row the hub keys by its name moved, so it keeps its apps, order, ledger and event cursor)
- `migrate.ts` (`space peer migrate` on the hub: a legacy peer moved onto a connection under its name, `POST /api/peers/:peer/migrate`)
- `adopt.ts` (the peer's side, `POST /api/peer/connections/adopt` over HTTPS only: the connection back to the calling hub, its token in the `.env` and the running environment)
- `api.ts` (hub routes; the app proxy also reaches an app a package connection shares).

Design notes in `docs/peers.md`.

### src/space/permissions/

What an agent may do (docs/permissions.md):

- `types.ts` (the levels, switches, scopes and the page's view; shared with the panel)
- `store.ts` (`permission_policies` in space.db)
- `service.ts` (the lookup from the agent outwards, a team member's level kept in its team row, a turn's question to the person)
- `subjects.ts` (the agents, apps and projects a policy can be set for)
- `run-gate.ts` (an owner's routes open to a turn's run token under a switch)
- `app-rules.ts` (which routes the switch `apps` opens, and what the person is asked)
- `api.ts` (`GET/PUT /api/permissions`, `/api/permissions/resolve`)
- `microphone.ts` (which apps may use the microphone: `app_microphone` in space.db, `GET/PUT /api/permissions/microphone`).

### src/space/prices/

Every price ai-space uses, from one place (docs/prices.md):

- `tables/` (the checked-in list prices per vendor, `openai.json`, `anthropic.json`, `deepseek.json`, `minimax.json`, and Model Watch's rows, `model-watch.json`, written by `bun run sync-prices`)
- `price.ts` (the Price type, cost of an answer, the owner's `gateway-prices.yaml`, models.dev's trim)
- `catalogue.ts` (the published catalogue: built from `tables/`, validated, fetched daily into `run/`)
- `book.ts` (`PriceBook`: the owner's file → the catalogue → models.dev, as a vendor's list price or a gateway provider's price; the active book every consumer asks)
- `model-watch.ts` (Model Watch's rows as gateway prices)
- `gpt.ts` (`/api/model/pricing` and the ledger's read-time GPT estimate)
- `guard.ts` (what a new catalogue changes and the bound for publishing it unreviewed)
- `index.ts` (what the rest of ai-space imports).

`bun run prices build|check`; `.github/workflows/prices.yml` publishes.

A price literal anywhere else fails `one-place.test.ts`.

### src/space/remote/

Remote access (docs/remote.md):

- `service.ts` (`RemoteAccess`: on or off, the link, the certificate and its renewal, the entry, revocation; the files in `<workspace>/remote/`)
- `trouble.ts` (what keeps a Space from being reached, as one word for the page and the command), `apart.ts` (offline, or a blocked port), `offer.ts` (the one offer a new Space makes)
- `api.ts` (`/api/remote`)
- `entry.ts` (the listener for what comes through the relay: `RemoteDoor`, which decides who gets in, and `remoteRoutes`, which puts it before every route), `through.ts` (`isRemote`: whether a request came that way)
- `pairing.ts` (`PairingBook`: codes, claims, the answer), `page.ts` (`/pair`, what the device shows)
- `link.ts` (the Space's connection to the relay), `tunnel.ts` (the way to it through an HTTP proxy), `protocol.ts` (what both sides say; names made from keys; `SPACE_RELAY`)
- `acme.ts`, `csr.ts` (a certificate by DNS proofs)
- `relay.ts` (the relay and its limits), `register.ts` (`Register`: the Spaces a relay knows, their places, the queue, the week's certificates, the month's amounts), `sni.ts` (the server name of a TLS hello), `splice.ts` (two sockets joined, with a rate limit and a limit on what stands still), `dns.ts` (the relay's name server), `relay-host.ts` (all of it as one program, for `space relay serve`: the lists, the status socket, the bounded log)
- `testing.ts` (a certificate authority for tests).

### src/space/router/

A hostname for every app without a per-app registration (docs/router.md):

- `types.ts` (routes, status)
- `config.ts` (`SPACE_ROUTER`, `SPACE_DOMAIN`, `SPACE_ROUTER_PORT`, `SPACE_PANEL_HOST`)
- `table.ts` (registry to routes: wildcard / explicit / conflict)
- `caddyfile.ts` (routes to a Caddyfile, pure)
- `caddy.ts` (write when changed, reload over the admin socket)
- `router.ts` (coalesced sync after every registry change, last result)
- `api.ts` (`GET /api/router`, `POST /api/router/sync`)
- `direct.ts` (`GET /_space/direct`, docs/router.md#the-direct-origin: the probe a panel page on another Space makes to learn whether an app's or a package's direct name reaches this Space from its browser; CORS for allowed origins only)
- `near.ts` (`GET /api/direct/near`, docs/router.md#the-near-hint: a client's network address, `sameNetwork`, and the Spaces whose connection dials from the caller's network)
- `mesh.ts` (docs/router.md#the-mesh-origin: which of this machine's interfaces holds its tailnet address, polled so the mesh site appears when the mesh client comes up and goes when it stops)
- `index.ts` (what the rest of ai-space imports)
- `app-url.ts` (a manifest's `url` on this machine: the `SPACE_APP_URL_<NAME>` override, a path `url` resolved against `SPACE_DOMAIN` or the service's loopback port, and its loopback form for a viewer here; applied in `src/index.ts` before the panel's registry gets the manifest).

### src/space/runtimes/

The AI runtimes a space starts, one layer for the model service, the scheduler and the panel:

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (the three operations, specs, adapter interface)
- `kinds.ts` (what each runtime kind can do, one row per kind: its CLI and sign-in command, price vendor, chat images, resuming at an earlier message, rewind, the answer options it takes, ssh machines, the default model choice; the modules that use runtimes ask it instead of comparing kind names; `chatFeatures` stays in `types.ts`, which the panel imports)
- `process.ts` (spawn and collect with process-group kill)
- `npm-shim.ts` (Windows: the program an npm-installed CLI's `.cmd` starts, docs/runtimes.md#windows)
- `claude-code.ts`, `codex-stream.ts` (opt-in local app-server text deltas)
- `live.ts` (live chat: one process per conversation, its pool and its approval and steer events)
- `claude-figures.ts` (a turn's own share of the running totals on Claude Code's result lines, docs/develop.md#a-turns-share-of-claude-codes-totals)
- `retry.ts` (that a runtime asks the model service again, and why: read from Claude Code's line, written from Codex's)
- `claude-live.ts` / `codex-live.ts` / `deepseek-live.ts` / `agy-live.ts` (live chat over each runtime's protocol; DeepSeek Harness and Antigravity CLI use ACP: approvals, resume, cancel, no steering)
- `acp-peer.ts` (the Agent Client Protocol's transport, shared by all that speak it), `acp.ts` / `acp-live.ts` / `acp-presets.ts` (any ACP agent declared as `kind: acp`, docs/runtimes.md#acp-agents)
- `codex-cli.ts` (text completions, local or SSH; local agent runs, persistent chat, and images through its image tool)
- `deepseek-harness.ts` (`dsh --profile headless`; a `deepseek-account` provider uses the signed-in account)
- `space-harness.ts` (ai-space's own harness as a runtime, docs/runtimes.md#the-space-harness: this installation's `space harness` over Claude Code's protocol, its model from the built-in model gateway) with `space-harness.bunfig.toml` (the empty Bun configuration that keeps a project's own out of it) and `harness-transcript.ts` (its sessions as the lines of a Claude Code transcript)
- `agy-cli.ts` (Antigravity CLI: local `agent` and `chat` via headless stream-json and `agy acp`, never `complete`)
- `anthropic-api.ts` (answers with images as base64 blocks; with `gateway: space`, answers and pictures through the built-in model gateway)
- `own-access.ts` (whether a CLI that is not signed in is set up to answer all the same: an address, a key, a helper or a cloud account; no value is read out)
- `claude-settings.ts` (the `--settings` files that keep the gateway token of a Claude Code process out of its arguments)
- `gateway-env.ts` (the environment a Claude Code process gets to answer through a model gateway, the built-in one or another by its address: `gateway:` in `runtimes.yaml`; whether a gateway at an address answers)
- `gateway-models.ts` (the model gateway's own models as a conversation's pick: the two derived runtimes' names, the pick's value and the refusal of a model that is gone; pure, shared with the panel)
- `plain-command.ts` (whether a shell command a runtime asks about is one plain call of a named command)
- `transcripts.ts` (past chat sessions from each runtime's records) with `tool-text.ts` (how a tool call reads in a chat, shared with the live stream's `src/space/agents/steps.ts`; pure) and `sent-images.ts` (the pictures a person sent, by an id of their bytes)
- `codex-rollouts.ts` (Codex's saved conversations, plain, compressed, archived or in segments: found and read in one place, docs/runtimes.md#codex-rollouts)
- `cli-handoff.ts` (the runtimes' own interactive CLIs on a Develop session's conversation, docs/develop.md#chat-or-cli: each one's command line, and the conversation it wrote found afterwards)
- `tar.ts` (a ustar archive built in memory: the prompt and images the claude-code adapter sends over ssh in one stdin stream)
- `discover.ts` (the agent CLIs installed on this machine, found by their `--version`, and the `runtimes.yaml` `init` writes for them)
- `config.ts` (`runtimes.yaml` and the `.env` fallback)
- `edit.ts` (the comment-keeping text edits of `runtimes.yaml` ai-space makes itself: a runtime added for a CLI found here or for the built-in model gateway; each result parsed before it is written)
- `registry.ts` (by name, `runtime/model` resolution and four capability tiers: basic/基础 = Haiku/Luna/DeepSeek Flash/Gemini 4 Hydrogen, junior/初级 = Sonnet/Terra/DeepSeek Flash/Gemini 4 Carbon, intermediate/中级 = Opus/Sol/DeepSeek Flash/Gemini 4 Neon High, advanced/高级 = Fable/Astra/DeepSeek V4 Pro/Gemini 4 Neon XHigh)
- `install.ts` (installing Claude Code and Codex from the page with the vendors' own installers, `/api/model/install`)
- `cli-run.ts` (what signing in and installing share: the person's environment, the vendors' hosts, last words without secrets)
- `login.ts` (signing in to Claude Code and Codex from the page: their own commands run and followed, `/api/model/login`)
- `codex-upgrade.ts` (codex tiers from the installed CLI's `codex debug models` at boot; `space codex-upgrade` updates the CLI and restarts)
- `testing.ts` / `testing-dsh.ts` / `testing-dsh-acp.ts` / `testing-agy.ts` / `testing-acp.ts` / `testing-live.ts` / `testing-codex.ts` / `testing-codex-stream.ts` (the CLI stand-ins tests use), `testing-long.ts` (a long turn for them); `fixtures/` (recorded runtime lines).

Design notes in `docs/runtimes.md`.

### src/space/scheduler/

Scheduled and event-driven tasks:

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (data model)
- `schedule.ts` (at/every/cron next-run math)
- `events.ts` (event names, trigger matching, run payload)
- `store.ts` (bun:sqlite: tasks, runs, events)
- `targets.ts` (http/command/agent runners)
- `scheduler.ts` (engine: ticks, publish, pending delivery)
- `api.ts` (HTTP routes).

Design notes in `docs/scheduler.md`.

### src/space/services/

- service supervision (docs/supervision.md), under `SPACE_SUPERVISOR=space`: `index.ts` (what the rest of ai-space imports)
- `manager.ts` (the `ServiceManager` interface both backends implement, each manager's default unit directory)
- `host.ts` (the host's manager built once at boot for the supervisor and the packages that run on their own, and its unit directory with `SPACE_SERVICE_UNITS` in front)
- `unit.ts` (the `space-<app>.service` unit and its environment file, pure)
- `systemd.ts` (`systemctl` with an injectable runner)
- `plist.ts` (the macOS LaunchAgent `space.<app>`, its wrapper and shell environment file, pure)
- `launchd.ts` (`launchctl` with an injectable runner, waits for a job's process group on stop, log files and their rotation)
- `schtasks.ts` (Windows: ai-space's own service as a Task Scheduler task started at logon, its launcher and `schtasks.exe` with an injectable runner; it supervises no app yet)
- `supervisor.ts` (reconciles each app's unit with its manifest on every sync, removal, conflicts with the operator's units, hand-over)
- `api.ts` (`GET`/`POST /api/apps/:app/service`)
- `server.ts` (ai-space's own background service, not an app's: see below)
- `testing-systemd.ts` (the in-memory systemd behind `Systemctl` the supervisor tests drive); `supervisor.test.ts` checks the supervisor as a state machine, every world reachable from four starts to a depth of 8, with the contract checked on each step and a way back to running from each.

`server.ts` is ai-space's own background service on this machine, the one place that knows the service manager (docs/release.md#the-background-service): the systemd user unit rendered from `deploy/ai-space.service`, the LaunchAgent `ai.space.server` and on Windows the Task Scheduler task `ai-space`, `serviceInstall`/`Start`/`Stop`/`Restart`/`Remove`/`Status` over `systemd.ts`, `launchd.ts` and `schtasks.ts`, the workspace of the installed unit, `serviceInfo` (`space service info --json`: the unit, whether it runs, its root and `source` release/checkout/unknown, read only; AI Space Desktop decides by it what it may manage), and the plan and run of `space uninstall`.

`deploy/install.sh` calls it; `install`, `remove` and `uninstall` refuse a workspace the retired Local edition's app marked as its own (`installation.json` with `"managedBy": "ai-space-local"`).

`__golden__/` holds the files `server.test.ts` pins (`ai-space.service`, `ai.space.server.plist`) and `launchd.test.ts` pins (`space.demo.plist`).

### src/space/shortcuts/

Actions run from the command box and the Shortcuts panel (docs/shortcuts.md):

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (actions, runs, templates)
- `spec.ts` (the `action:` block of a capability)
- `pattern.ts` (bounded sentence-pattern automaton with named input slots)
- `agent-intents.ts` (backend-configured sentence routing to skill-equipped app agents)
- `calc.ts` (the calculator's parser, shared with the page)
- `ranking.ts` (name scoring; the panel's command box ranks with it)
- `resolve.ts` (shared deterministic command parsing exposed by the agent routes)
- `interpret.ts` (the last layer: unit count, the basic-tier model prompt and the check of its answer)
- `time.ts` (relative dates and periods in a zone)
- `store.ts` (bun:sqlite: runs)
- `service.ts` (catalogue and executor: built-ins, bus and peer calls, task runs, idempotent retries)
- `api.ts` (HTTP routes).

### src/space/speech/

Speech for apps and the panel, one contract over several providers (docs/speech.md):

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (capabilities, kinds, the adapter interface, errors, `languageHint`, `speechContext`: the person's terms merged into a dictation's context, `tidyTranscript`)
- `config.ts` (`providers.yaml`'s `speech:` section, its `terms:`, and the built-in one-provider default)
- `spec.ts` (the manifest's `speech:` section, `local-only`)
- `voice-studio.ts` (the self-hosted adapter: the app here or on a peer, through the bus and the peer's app proxy)
- `speech-server.ts` (the `speech-server` kind: a server that speaks the speech-server interface at its own addresses, the identity probe, the address chosen and re-chosen)
- `openai.ts` (the `openai-compatible` adapter, to a vendor or through the built-in model gateway: `gateway: space`)
- `minimax.ts` (the `minimax` kind, docs/speech.md#kinds: MiniMax's own speech API, hex audio inside JSON; through a gateway provider its key and root, the call straight to MiniMax)
- `gemini.ts` (the `gemini` kind, docs/speech.md#gemini: live transcription through Google's Live API, its frames translated into the Space's live protocol by a socket of this process)
- `whole.ts` (the live protocol over a provider that only takes files, docs/speech.md#live-over-files: what is said is kept and transcribed in parts, the words at the end)
- `prices.ts` (a provider's `price:`, else the vendor's list price from `src/space/prices/`)
- `wav.ts` (a WAV's length)
- `store.ts` (the `speech_calls` ledger and sums)
- `service.ts` (choosing a provider, fallback on account and link failures, voices, local-only, status cells, rows)
- `live.ts` (`WS /api/speech/live` between the client and a provider's socket; `openLive`, the same relay for a session inside this process)
- `api.ts` (`/api/speech/*` and the older `/api/voice*` routes)
- `corrections.ts` (corrections said while dictating, docs/speech.md#spoken-corrections: the switch, the question to a model, adding a term)
- `length.ts` (how long one dictation may be, docs/speech.md#how-long-one-recording-may-be: the setting and `/api/voice/length`)
- `testing.ts` (a WAV for tests).

### src/space/storage/

Per-app storage:

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (data model)
- `db.ts` (open by URL on Bun's `SQL`, migrations)
- `spec.ts` (`storage:` manifest section)
- `storage.ts` (database and blob store provisioning, inventory, `space.env`)
- `api.ts` (HTTP routes).

Design notes in `docs/storage.md`.

### src/space/storage/backup/

Backups:

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (spec, snapshot manifest, keys)
- `spec.ts` (`backup:` manifest section, per-app minute)
- `snapshot.ts` (staging: `VACUUM INTO`, file copy with excludes)
- `archive.ts` (tar + zstd, hashing)
- `target.ts` (file and S3 backends)
- `config.ts` (which target and account the environment names)
- `settings.ts` (Settings › Backups: read, test and change the target, back up every app; docs/backup.md#settings)
- `catalog.ts` (sidecars in the target, and the index read again from them)
- `store.ts` (`backups` index in space.db)
- `retention.ts` (counted keep)
- `run.ts` (one backup run + prune)
- `verify.ts`, `restore.ts`, `tasks.ts` (the scheduler tasks)
- `api.ts` (HTTP routes)
- `cli.ts` (`backup`, `backup-verify`, `backups`, `restore` subcommands).

Design notes in `docs/backup.md`.

### src/space/talks/

The conversations apps start (docs/talks.md), with `talks.test.ts` (the question, the level, who reaches what, the limits, over the real chat route, stores and permissions):

- `types.ts` (the wire shapes, and what the page and the shell say to each other; shared with both)
- `store.ts` (`app_talks` and `app_talk_grants` in `space.db`)
- `service.ts` (the person is asked, the turn starts at their level, the app follows it and goes on with it)
- `api.ts` (`/api/talks*` for apps, `/api/permissions/talks` for the owner)
- `page.ts` (`/_space/talk.js` and `/_space/talks` on the app's own origin).

### src/space/team/

The team (docs/orders.md#team): `store.ts` (`team_members` seeded with the Director, the Engineer and the Fix Engineer, permission modes), `api.ts` (`GET/PUT /api/team` and its rules, peers' agents as members).

### src/space/terminal/

The web terminal (docs/terminal.md):

- `index.ts` (what the rest of ai-space imports)
- `config.ts` (`SPACE_TERMINAL_*`, the environment strip)
- `pty.ts` (the forkpty helper, `Bun.Terminal` and `python3` PTY backends; `pty_helper.py`, and `pty_helper.c`, used when a release carries it built as `runtime/space-pty` or `SPACE_PTY_HELPER` names it; on Windows `conpty_helper.ts`, the same frame protocol over a pseudoconsole through `kernel32`)
- `service.ts` (sessions, cap, idle sweep, a shell kept while its connection is lost and taken up again; its tickets and passphrase lockout through `auth/passphrase.ts`)
- `output.ts` (a session's recent output, bounded and in memory, and the screen modes that were on where it starts)
- `store.ts` (audit rows in `space.db`)
- `api.ts` (routes, same-origin check, the `websocket` handler, the bridge to a peer's terminal)
- `testing.ts` (tests only: a page's end of a session).

### src/space/usage/

How often apps, agents and the panel's windows are opened and for how long (docs/usage.md):

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (kinds, windows, the merge limits)
- `store.ts` (bun:sqlite: `usage_opens`, `usage_sessions`, device foreground intervals and app attribution in `usage_device_segments`, and deduplicated app opens in `usage_device_opens`)
- `service.ts` (validation, the `RunRegistry` hooks)
- `api.ts` (`/api/panel/usage/open`, `/api/usage`, `/api/panel/usage/device`, `/api/panel/usage/device/open`, `/api/usage/devices`, `/_space/usage.js`, `/_space/usage/beat` with the router's `X-Space-App`)
- `script.ts` (the page's heartbeat script).

### src/space/work/

What waits for the person, what runs and what ended lately on every machine, read out of the conversations, and the person's answers:

- `index.ts` (what the rest of ai-space imports)
- `types.ts` (the wire shapes, shared with the page)
- `list.ts` (the conversation list read as work; pure) with `list.test.ts`
- `plan.ts` (the to-do list of each running turn) with `plan.test.ts`
- `asks.ts` (what this machine's conversations ask, the digest of what was shown, the answer)
- `service.ts` (the list, one conversation's requests and the answer, here or on its peer; the widget) with `service.test.ts` (a phone and a computer joined over HTTP)
- `outside.ts` (Claude Code sessions started outside ai-space, as the plugin's hooks tell of them; in memory) with `outside.test.ts`
- `outside-api.ts` (`POST /api/work/outside`, its token and the file the hooks read) with `outside-hook.test.ts` (the plugin's script against the route)
- `notices.ts` (other machines' conversations told of here, `work_told` in `space.db`) with `notices.test.ts`
- `api.ts` (`/api/work*`, `/api/peer/conversations/:id/asks` and `/answer`).

Design notes in `docs/work.md`.

### src/space/worktrees/

The git worktree of a piece of work, made and recorded by the platform (docs/worktrees.md):

- `index.ts` (what the rest of ai-space imports)
- `store.ts` (bun:sqlite: `worktrees`, one row per worktree made, kept after it is removed)
- `git.ts` (git run without a shell or a prompt, with a time limit)
- `service.ts` (the main checkout, the fetched base, the name and path, `git worktree add`, status: ahead, behind, dirty, merged; remove with the dirty check; the sweep)
- `api.ts` (`/api/worktrees*`: the owner, or a turn's run token bound to its topic and delegation)
- `diff.ts` (a worktree's diff against its base: committed, uncommitted and untracked, files and hunks with both line numbers, binary and large files named only, the size caps; excerpts of a line range)
- `comments.ts` (bun:sqlite: `worktree_comments`, drafts on lines of the diff with the hunk's text; the one message every draft is sent as)
- `base.ts` (the commit a branch's own work starts at, after a rebase or a merge of a newer base; the Develop page's too)
- `seen-lines.ts` (the lines a diff comment is written on, as the pages send them and the Server checks them; shared with the page's bundle, docs/worktrees.md#comments)
- `changes-api.ts` (`/api/worktrees/:id/diff` and `…/comments*`)
- `race-stats.ts` (a racer's worktrees with their diff counted, for a race; docs/orders.md#race)
- `pr.ts` (a worktree branch's pull request as `gh` tells it, docs/worktrees.md#pull-requests: one `gh pr view` with its checks; the failing checks' log tails and unresolved review comments read on demand; every failure a state)
- `pr-service.ts` (each live worktree's pull request looked up on a paced timer until merged or closed, kept on its row, `space/worktree.pr` published, failing checks and a merge notified, checks or comments sent to the topic as one message)
- `pr-api.ts` (`/api/worktrees/:id/pr/refresh` and `…/pr/send`).

## src/space/: single files

### src/space/activity.ts

What the Space is doing right now (tasks, model calls, agent turns, terminals, package operations), so an update can wait for a quiet moment instead of cutting the work off: `GET /api/space/activity`, the owner's only.

### src/space/config.ts

The workspace `.env` and the environment read into one `Config` (`loadConfig`), plus the openers the entry point and the CLI share (`openStorage`, `openBackups`, `backupTaskDefaults`). The checkout paths are `paths.ts`.

### src/space/defaults.ts

The apps a space comes with (`SPACE_DEFAULT_APPS`: cloned by `init`, their installers run by `install-defaults` once ai-space is up) and what `init` writes into a new workspace's `.env` (`newWorkspaceEnv`: no default apps, the package gateway's port; docs/install.md#a-new-workspace); `workspace-init.ts` runs them. The per-machine `SPACE_APP_URL_<NAME>` override of a manifest's `url` is `router/app-url.ts`.

### src/space/env-file.ts

The workspace `.env`, read and changed in one place: `parseEnvText` (what `workspace.ts` loads and `space service info` reads the port from), `quoteEnvValue`, `mask`/`isSecretKey` for showing values, the line edits (`setEnvText`, with `space setup`'s uncommenting or a block of its own under a header as options, `removeEnvText`, `commentEnvText`, `renameEnvKeysText`) under one key grammar, and `editEnvFile`, the atomic rewrite every writer goes through (`space setup`, Settings → Model gateway's keys, a peer's rename, migration and adoption), which keeps the file's mode (600 for a new one). Its tests pin what each edit does to a file.

### src/space/free-port.ts

Loopback ports nothing listens on: `freePort` (one the system picks) for a package's process, the package pilot and a new workspace's package gateway, and `portFree` (whether one given port can be bound) for that gateway's preferred port.

### src/space/extra-ca.ts

`NODE_EXTRA_CA_CERTS` of the workspace `.env`: the Server starts again in place with it, since Bun reads it only as a process starts (docs/install.md#a-certificate-authority-of-your-own).

### src/space/host-fs.ts

File operations whose guarantees differ by host: moving a staged directory to a destination that must be absent (`renameToAbsent`), moving one whose files may still be open for a moment (`renameDirectory`: an app's version switched right after its program stopped), making a directory's entries durable (`syncDirectory`), replacing a file by rename (`replaceFileSync`; Windows refuses while another handle is open, so it is tried again for up to two seconds), writing a file whole through a temporary file beside it on top of that rename, with an exact mode when one is given (`writeFileAtomic`, `writeFileAtomicSync`: runtimes.yaml, gateway.yaml, the workspace `.env`, price caches, agents' memory, W-Pages' objects), a directory only this user opens (`privateDirectory`: the mode, on Windows an access list; remote access's keys and socket), whether a file's mode can agree with a recorded executable flag (`executableAgrees`; Windows keeps no such bit), and a leading `~` made the home directory (`expandHome`: `~`, `~/` and the Windows `~\`, never `~name`), the one expansion `SPACE_HOME`, `SPACE_APPS`, a `file://` backup target, the Develop page and the `space` command's path arguments use.

And links in the workspace on a host that may refuse them (`hostLinking`, `linkDirectory`): a directory link is a junction on Windows, and a file link Windows refuses (no Developer Mode) becomes a copy its caller keeps current (`CLAUDE.md` in `guide.ts`).

### src/space/host-tools.ts

Programs found deliberately on the host: a macOS Command Line Tools stub (`/usr/bin/git`, `python3`, ...) counts as missing and is never started, and the user tool directories (`~/.local/bin`, `~/.claude/local`, `/opt/homebrew/bin`, ...) where agent CLIs are installed, which the Server's LaunchAgent puts on the bare PATH launchd gives it; the search path's separator and the spelling of its variable on Windows (`pathOf`, `withPath`); `hostShell`, the POSIX shell every command string runs in (the caller's `sh` or `bash`; on Windows the one Git for Windows ships, or `SPACE_SHELL`).

### src/space/identity.ts

`GET /api/space` (public): product, API level, version, edition (always `server`; `edition` and `installation` stay for the clients that decode them), and for the operator the Space's id and name, so a client knows what it reached (docs/editions.md#service-identity).

### src/space/instance.ts

One service per workspace: `start` holds an exclusive lock on `<workspace>/run/service.lock` (through `bun:ffi`: `flock`, or on Windows a handle opened with no sharing) for its life, and a second one exits saying who holds it (`run/service.json`).

### src/space/paths.ts

The checkout's paths (`SPACE_ROOT`, `SHARED_SKILLS`, `ENTRY`) and the command that runs its `space harness` (`spaceHarnessCommand`), from this file's place in the tree. It imports only `node:path`, so `version.ts` (and through it the release builds), the command line and the services that need a path in the checkout read them without loading what `config.ts` opens.

### src/space/port.ts

`reachHost`: where a process of this machine reaches a Server bound to `SPACE_HOST` (loopback for a wildcard). `SPACE_PORT` read by one rule (docs/install.md): `DEFAULT_PORT` (8700) when unset or blank, `listenPortOf` for the Server (0 to 65535, anything else refused) and `portOf` for every other reader (0 and a malformed value read as 8700). It imports nothing, so the command line and AI Space Desktop take it without the Server.

### src/space/proxy-env.ts

`bypassLoopback`: with a proxy in an environment, this machine's addresses in its `NO_PROXY` and `no_proxy`, the person's entries kept. Applied to the process itself (`src/cli/main.ts`, `workspace.ts` once the `.env` is read) and to the environments built for apps and for Claude Code on a model gateway (docs/install.md#behind-a-proxy). `proxyFor`: the HTTP proxy the environment names for a host, for the relay link, which is not a `fetch`. `isLocalHost`, `goesDirect`: an address of this machine or a private network is reached without a proxy. `fetchConfigured` and `openSocket`: a request and a client WebSocket to an address the person configured, by that rule and else through the proxy.

### src/space/secret-text.ts

Secrets known by the name before them (`DB_PASSWORD=`, `"token": "…"`, `Authorization: Token`, `Cookie:`), one rule for both readers: `hideNamedSecrets` for what a page sends (`feedback/context.ts` `redact`), `hasNamedSecret` for a memory fact about to travel (`agents/memory-sync.ts`). It imports nothing and is bundled into the Fix this script.

### src/space/release-names.ts

Where releases are published (`RELEASE_REPO`, `MIRROR_HOST`, `RELEASE_MIRROR`) and what a Server archive is called (`releaseOs`, `serverArchiveStem`, `SERVER_ARCHIVE`): one copy for `release/server.ts`, `manifest.ts`, `mirror.ts` and `space upgrade`, which may not import `release/`. It imports nothing; its test checks that `release/get.sh` and `get.ps1`, which run before Bun is there, keep the same repository and mirror.

### src/space/space-app.ts

`SPACE_APP` (`space`), the app name ai-space itself acts under and the one place it is defined: the operator's bus caller, the app of its own notifications, model calls, backups and logs, the app of the built-in agents. Reserved for it; a leaf with no imports, so the panel's bundles may read it.

### src/space/text.ts

`cutText(s, max)` and `clip(s, max)` (with an ellipsis) shorten a text by whole characters, so that no title or notification ends in half an emoji. Pure, shared with the panel.

### src/space/ui-kit.ts

Serves Space Tiles, the built-in apps' stylesheet `src/web/ui-kit/kit.css`, at `/_space/ui.css` (docs/ui-kit.md): the router sends every app hostname's `/_space/*` here, so a page links it on its own origin; read once, on every request under `dev`.

### src/space/uptime.ts

How long this Space's service has run across restarts (docs/usage.md#uptime): `uptime_segments` in space.db, one per start, its end moved by a 60 s tick and at shutdown; `GET /api/space/uptime`, and the operator's `uptime` field on `GET /api/space`.

### src/space/version.ts

The one version of ai-space: `package.json`'s, the copies the phone clients' projects and the Electron client's `package.json` keep, and `bun run set-version <x.y.z>` that rewrites them all (docs/editions.md).

### src/space/version-compare.ts

`newerVersion`, the one comparison of two versions (`major.minor.patch` by number, a leading `v` and any suffix ignored) that `space upgrade`, the app catalog, the app studio and AI Space Desktop's first launch use; it imports nothing, so the desktop client's main process takes it without the Server.

## src/web/

### src/web/

The web UI, bundled by Bun as the Server starts:

- `index.html`, `main.tsx` (root: owns the page language)
- `App.tsx` (launcher: the row of screens, the library on the left, home by default; one floating panel open at a time)
- `Window.tsx` (the one window shell every floating window uses: `Window` with its head, sizes, scrim, motion, the single Escape and Tab listener and focus return; `Dialog`, `ConfirmDialog` and `useConfirm` for confirmations and small forms; `IconButton`; `useLinger` for the exit) with `window-rules.ts` (its rules without React or the DOM: which layer takes the keys, what Escape does, the scrim click, the Tab cycle, the sizes)
- `Controls.tsx` (the shared controls with behaviour of their own: `ConfirmButton`, the second-click confirm for small or reversible actions; `SearchField`; `Segmented` and `onTabKeys`; `Toast`)
- `leaving.ts` (what a page saves, or asks about, before it goes away)
- `grow.ts` (a text box as high as its text, where the browser has no `field-sizing`)
- `web-view.test.ts` (no page calls what an older Android web view lacks)
- `mic.ts` and `MicNotice.tsx` (a refused microphone, said once for the panel and its apps, with the way to the switch)
- `Glyph.tsx` (`Glyph`, the panel's line icons on a 16px grid: window controls, composers, a chat's tool rows, Orders and Develop)
- `States.tsx` (a pane's states: `EmptyState`, `Loading` with the one `Spinner`, `Notice`), the CSS primitives beside them in `styles.css` (`.btn2`, `.linkbtn`, `.chip`, `.seg`, `.field`, `.search`, `.composer`, `.switch`; design-guidelines.md 10.2 "Controls")
- `styles.test.ts` (one spinner keyframe, no outline taken away without a ring)
- `screens.ts` (screen operations: seed, pin, unpin, move, add, rename, remove, search match; the built-ins, `BUILTINS`, and `BUILTIN_PAGES`, each one's title, blurb and fallback icon)
- `storage.ts` (this browser's `localStorage` behind one guard: `stored.get`/`set`/`remove` and `getJson`/`setJson`, where refused storage reads nothing and keeps nothing; `browserStorage()` for code that takes a storage to test with; every key keeps the name it was first saved under)
- `front.ts` (which front end a document shows, the shell or the old panel at `/classic`, by its path, the user agent and the host's mark) with `front.test.ts`
- `panel-link.ts` (links that open one of the panel's windows by the address's fragment, `#inbox`, `#chat=<app>/<agent>&text=`, as the desktop client opens them)
- `Library.tsx` (every app, agent and widget with search, kind filter and Add)
- `ScreenNav.tsx` (the edges, the dock, a phone's row of the same buttons at the top of the page, and the first-use hint)
- `Omnibox.tsx` (the home screen's command box: search, actions, ask Space Assistant, voice input; its ranking rules are `src/space/shortcuts/ranking.ts`)
- `shortcuts.ts` (reading typed text as an action: arithmetic, conversions, keywords, dates, task names)
- `ActionRunner.tsx` (one action's form, run and result card, shared by the box and the window)
- `Shortcuts.tsx` (the Shortcuts window: catalogue and recent runs)
- `Tiles.tsx` (app and agent tiles, widget cards)
- `widgets/` (a screen's widget cards, their layout and the widget preview, its own section below)
- `AppForms.tsx` (add and uninstall dialogs, on `Dialog`)
- `AppCatalog.tsx` (the app catalog's client side: `useCatalog` with install, upgrade, rebuild, uninstall and the owner's confirmations, and the home screen's first-use card)
- `Store.tsx` (the App Store built-in page: discover, installed, updates, an app's details)
- `Settings.tsx` (the Settings window: its section switch, a section's sub-pages with their back row, and `useSettings`, which section and sub-page it shows, kept once by `App.tsx` for every place the window is drawn)
- `SettingsNav.tsx` (the settings' sections, their icons and the remembered section) with `settings-host.ts` (sections a host such as the desktop client adds to the navigation and draws itself, and its direct check, docs/panel.md#a-hosts-own-settings-sections)
- `ModelPreference.tsx` (the Space's default model), `VoiceLength.tsx` (General › Longest dictation), `DeviceSettings.tsx` (Settings › Connect a device: the code and the link, the devices, what keeps it from working; docs/remote.md), `HookSettings.tsx` (Automation › Webhooks: addresses, what came in, the secret once; docs/hooks.md), `MessengerSettings.tsx` (Settings › Chat apps: the Feishu app and who may write; docs/messengers.md), `BackupSettings.tsx` (Settings › Backups: where snapshots go, tested before it is saved; docs/backup.md#settings), `MemorySettings.tsx` (Settings › Memory: the agents' memory files of a scope, read, edited or deleted), `NotifySettings.tsx` (Settings › Notifications: each app that has sent something, set to everything, alerts only or off for the inbox, its badges and the desktop's system notifications), `FeedbackSettings.tsx` (Settings › Feedback: the Fix this button, the Fix Engineer's machine and model, which apps show it, recent feedback, the peers' apps)
- `OpsStatus.tsx` (the top of the status page: every machine's problems, resources and inspections, docs/ops.md)
- `SettingsStatus.tsx` (the settings' services, backups, peers, runtimes and speech providers)
- `Packages.tsx` (package installation, version changes and directional sharing)
- `theme.ts` (panel appearance: presets and their backdrops, light/dark/system mode, per-mode overrides, the widget style, storage and migration, import/export)
- `ThemeSettings.tsx` (the appearance rows of the settings)
- `by-finger.ts` (whether the page is used with a finger: phones and tablets, a Linux phone in the desktop client too; the client asks it of the computer it runs on) with `by-finger.test.ts`
- `zoom.ts` (the page's own zoom, which the shell's text size sets, for code that mixes a pointer's position with a style's px)
- `Chat.tsx` (chat panel with runtime/model-tier selection for every agent) with `agent-groups.ts` (one tile and one chat entry per agent, whatever the number of machines it runs on; docs/peers.md#agents-on-several-machines)
- `ChatCards.tsx` (the cards under an agent's reply, each item's current state read from its app, Undo while the token is good; docs/chat-cards.md)
- `letter-key.ts` (the letter of a shortcut's key press on this person's keyboard; over `src/space/letter-key.ts`)
- `ime-keys.ts` (which key presses are an input method's, and whether one sends a message; every Enter and Escape of a text field asks it)
- `reply-file.ts` (the click on a file to save: asked about first, so the page can say why there is none)
- `chat-markdown.ts` (a reply's Markdown as HTML, escaped first: the person's HTML and non-HTTP links stay inert; `mdBlocks()` gives it block by block, for a reply that is still written)
- `math-text.ts` (finds a reply's formulas and keeps them as written), `math.ts` (the `<md-math>` element that draws them, and copying them), `math-draw.ts` (KaTeX with its styles and fonts, loaded with the first formula; `fonts.d.ts` types the font files) (docs/panel.md#formulas)
- `kept-answers.ts` (a half-given answer to an agent's question, kept in this browser)
- `chat-images.ts` (pictures read for a message, a too large one made smaller, under the server's limits)
- `live-stream.ts` (an event stream followed over a poor network: its silence noticed, had again for as long as it is wanted; `testing-net.ts` is the tests' scripted network and page), `connection.ts` (whether what the page wants of its Space comes, which leg is down when not, and when that is worth a word)
- `watch-stream.ts` (the chat's watch streams held only while the page is visible, so hidden tabs free their connections)
- `voice.ts` (voice input: the live transcript, the capture worklet, the language setting, `LiveVoice` over the speech socket)
- `spoken-edits.ts` (corrections found in dictated words, each to be taken back: the message boxes and the desktop client use it; docs/develop.md#spoken-corrections)
- `spoken-words.ts` (a recognizer's segments put together, and hesitations left out; used by the same two)
- `AskedText.tsx` (what an approval asks for, whole, in a box that scrolls and says when there is more)
- `ChatWork.tsx` (the chat's approval and question steps, the delegation step and a run's steps, shared with the Orders page)
- `run-follow.ts` (a run's event stream read and followed, the chat window's turns included (`followRun` with the request that starts one); answers, steers and stops posted)
- `LongWords.tsx` (a very long message of the person's, folded to its first lines wherever messages are shown)
- `ChatToolRow.tsx` (a tool call as one line with its glyph, opening to its input and output)
- `chat-request.ts` (captures runtime/model and permissions for each queued turn)
- `assistant-choice.ts` (the chat's runtime/model pick as the Space keeps it, and the one-time move of the browser's earlier pick; docs/assistant.md#choices-and-options)
- `ChatSearch.tsx`, `chat-search.ts` (the chat's search box over every agent's sessions and its marked snippets; docs/sessions.md#search)
- `Tasks.tsx` (scheduled tasks panel with per-task runtime/tier selection)
- `Events.tsx` (the bus: catalogue, recent events and their deliveries)
- `Inbox.tsx` (every app's notifications as threads, read and done, apps set to alerts only)
- `InboxThread.tsx` (an opened thread's reply target, its approvals and questions, what was sent and the reply box; the declared actions)
- `Pages.tsx` (the W-Pages window: frames W-Pages' own view at `/pages/` with the panel's language, scheme and accent)
- `pages/` (W-Pages' view, the app's DOM page moved: `index.html`, `app.ts`, `threads.ts`, `ui.ts`, `i18n.ts` with its own dictionaries, `styles.css` on Space Tiles; `kinds/<kind>/` each kind's viewer and public page, `shared/` the frames and canvas they share)
- `orders/` (the Orders window, its own section below)
- `OrdersBits.tsx` (the status glyph, monogram, lead chip and the pill menu; Orders and Develop draw them)
- `ChangesParts.tsx` (what a worktree's Changes and the Develop page's Changes tab draw alike: a file's hunks with line numbers and comments, the comment box, a comment's card; each passes its own data and requests) with `changes-rules.ts` (their rules without React: selection, the range sent, where a comment is drawn)
- `orders-rules.ts` (the Orders window's rules without React, some of them Develop's too: grouping, unread, search, row lines, the lead's runtime, the commands, the board's cards, what opens first)
- `run-options.ts` (the run options Orders and Develop share and their names: `EFFORTS`, `EFFORT_KEY`, `PERM_KEY`)
- `remote-desktop/` (the Remote Desktop window, its own section below)
- `develop/` (the Develop page, its own section below)
- `Terminal.tsx` (terminal panel: xterm.js over the terminal routes) with `TerminalKeyRow.tsx` and `terminal-keys.ts` (the key row on a phone and its table, kept the same as the iPhone and Android clients'), `terminal-link.ts` (one session as a page holds it: its connection and taking it up again after a lost one, for Develop's terminals too), `terminal-pass.ts` (the passphrases typed, each kept for its own machine), `terminal-copy.ts` (a program's copies to the clipboard, OSC 52: writing only), `terminal-width.ts` (how many cells a character takes, emoji as programs count them), `TerminalNotice.tsx` (the line over a terminal: a copy that waits for a click, a paste too long)
- `gate.ts` (whether this browser is still let in: an expired sign-in told from an outage, and nothing sent until the next one; docs/auth.md#a-sign-in-that-expired)
- `Auth.tsx` (built-in sign-in card, the signed-out watch, the settings' account rows)
- `AppModels.tsx` (per-app and per-tag model overrides) with `AppGroupList.tsx` (one machine's apps as lines that open an app's page, the list it shares with `Tasks.tsx`, each giving its own summary)
- `CliInstall.tsx` (installing an agent CLI, in the same places), `cli-follow.ts` (following a sign-in or an install to its end)
- `CliSignIn.tsx` (signing in to an agent CLI: the start page's card and Settings → Models)
- `MachineClis.tsx` (Settings → Models: the agent CLIs on each machine and a link to Settings → Model gateway; the tier pickers that page uses)
- `GatewaySettings.tsx` (Settings → Model gateway: the built-in model gateway's providers, keys, models and test, then its groups, Claude Code on it and prices) with `GatewayMedia.tsx` (its speech and picture lines: the providers in order for ASR and TTS, a test picture), `Fold.tsx` (one settings line that opens in place) and `VendorMark.tsx` (a vendor's own mark by gateway preset, a globe for any other address; path data from Lobe Icons, MIT)
- `model-choices.tsx` (how every model picker shows a greyed or no longer offered choice)
- `call-trace.ts` (a model call's fallback and trace as text, without React)
- `UsageBudgets.tsx` (Model usage's daily budgets, with their form, and each runtime's limits) with `usage-format.ts` (its cost as text and the form's token count, without React)
- `Usage.tsx` (Model usage: the open Space's ledger by app, tag and model, its peers' calls on a hub, a call's fallback and trace)
- `Activity.tsx` (App usage: opens and time in use) with `activity-range.ts` (its windows and daily bars)
- `device-usage.ts` (this browser's device identity, its app opens and foreground beats for the usage service)
- `poll.ts` (`pollWhileVisible`: a period that stops while the tab is hidden, optionally read again on the window's focus) with `launcher-badges.ts` (`useLauncherBadges`: the launcher's background reads on it, the widget cards, the Inbox, Develop and App Store badges and the use counts)
- `direct.ts` (opening this computer's apps on their direct origin when the browser opted in, the hub names the Space as near, or the host confirms it, docs/router.md#the-direct-origin)
- `Pager.tsx` (the row of pages inside the desktop client: one scroller, sideways between pages and down the one in front) with `pager-rules.ts` (its wheel gestures, swipes and pull, without the page)
- `host-pages.ts` (built-in pages kept mounted inside a host's running panel, steered by the address's fragment) with `page-context.ts` (the page a window is shown as)
- `PetField.tsx` (pet picker)
- `Pet.tsx` (desk pet; the bundled pets: Claude and a dog)
- `space-mood.ts` (the one loop that reads the Space's mood for the pet and the agent tiles' rings)
- `copy-text.ts` (`copyText`, which also copies over plain http, where `navigator.clipboard` is missing; W-Pages' and the chat widget's bundles share it), `clipboard.ts` (`useCopied`, a copy button's timed "copied" state)
- `send-once.ts` (a person's message sent with one id and asked about until the Space answers; docs/panel.md#a-message-is-taken-once)
- `latest.ts` (`Latest`: which of several slow answers in one place still counts, for the chat's past sessions)
- `request-id.ts` (`requestId`, the UUID that names one submission, also where `crypto.randomUUID` is missing: plain http; the chat widget's bundle shares it)
- `messages.ts` (the English and Chinese dictionaries and `translate`, without React, so the desktop client's own pages share them)
- `unsaved-layout.ts` (what of the layout is still to be saved after another save went through)
- `i18n.ts` (language detection, `useLang`, `localized` for manifest text)
- `motion.ts` (`reducedMotion()`, the system's reduced-motion setting, and `scrollBehavior()` for a scroll the panel starts), `narrow.ts` (`data-narrow` and `data-box`, a page's or a box's own width for the stylesheets where a size container would hold a scroller), `offline-last.ts` (machines that do not answer, last in a list: pure), `pictures-again.ts` (a picture of this Space's that a weak link broke, asked for again)
- `format.ts` (time and number text without React, in the panel's language: relative times, a row's short time, dates, durations, a task's schedule, token counts for a usage table and for a transcript, the browser's zone)
- `styles.css`, `api.ts` (client types and fetch helpers: `getJson`, `sendJson`, `peerApi` for a route on this Space or through a peer, `loadPeer` for one peer's answer where an older core may lack the route)
- `shell/`, dashboards (docs/dashboards.md): `Dashboard.tsx` (the page and its Edit mode), `BoardCard.tsx` (one card of each kind), `BoardAdd.tsx` (the list to add from), `ShowCard.tsx` (a card in a conversation, with Pin), `ComponentFrame.tsx` (a component's frame and its messages), `board-data.ts` (the news stream, the lists and the component states every card shares), `board-rules.ts` (the order, framing, the draft that saves itself), `board.css`, `strings/board.ts`
- `early.ts` (the requests `index.html` makes before the script is here, handed to what asks for them) with `early.test.ts`
- `later.tsx` (a part of the page that comes when it is opened)
- `bundle.ts` (the page and its files built and kept packed) with `bundle.test.ts`, `routes.ts` (page and public files)
- `public/` (PWA shell, pet sprite, App Store, orders, W-Pages, settings, terminal, inbox and shortcuts icons, the Space Assistant agent avatar, `backdrops/` with the artwork of the presets that have one).

`bun run dev` serves it with hot reload.

Every user-visible string goes through `t()`; add the key to both dictionaries in `messages.ts` (design in `docs/i18n.md`).

### src/web/develop/

The Develop page (docs/develop.md); the launcher opens `Develop.tsx` from `App.tsx`. What it shares with Orders stays in `src/web/`: `OrdersBits.tsx`, `orders-rules.ts`, `run-options.ts`, `ChangesParts.tsx` with `changes-rules.ts`, `ChatWork.tsx`.

- `Develop.tsx` (the Develop page, docs/develop.md#the-page: what is open and the queued messages; its regions are `DevelopSidebar.tsx` (projects and sessions, pinned first, a drawer on a phone), `DirectoryPicker.tsx` (a folder to add as a project, or to make a new one in, here or on a peer), `DevelopConversation.tsx` (the session's turns, the running one with Stop), `DevelopComposer.tsx` (the message box: pictures, model, effort, permission, `@` files, `/` commands, the queue) and `DevelopPanels.tsx` (the right panel's tab strip), with `DevelopRewind.tsx` (Rewind to here, Undo, Restore points), `DevelopStatus.tsx` (session search, Needs you, the limit meter, the status bar, why a session cannot go on), `DevelopPalette.tsx` (the jump palette on ⌘/Ctrl K) and `DevelopCentre.tsx` with `centre-rules.ts` (the centre's tabs and its one split: the conversation, the terminal, the preview))
- its rules and reads without React: `develop-api.ts` (the page's routes and the Server's view types), `develop-rewind-api.ts` (rewind's), `develop-rules.ts` (the sidebar's grouping and order, a row's words), `develop-status.ts` (the Needs you count, the meter, resets), `develop-commands.ts` (the `/` list), `develop-composer-rules.ts` (the `@` and `/` token, earlier prompts, the queue, the context ring, drafts), `develop-new-session.ts` (the new-session dialog's choices and the remembered project and session), `develop-turns.ts` (the transcript as turns, live or restored)
- `composer/` (the box's parts: `ContextRing.tsx`, `QueueList.tsx`, `VoiceButton.tsx`, `dictation.ts` (what is being said into a box, and sending it once the last words are in), `spoken-text.ts` (the words heard joined to those typed meanwhile), `SpokenMarks.tsx` (corrections said, struck through in the box and listed under it), `session-report.ts`) and `panels/` (one file per tab: `Changes.tsx`, `Files.tsx`, `Terminal.tsx`, `PullRequest.tsx`, `HandIn.tsx` with `handin-rules.ts` (commit, push, create a pull request; inside Changes and Pull request), `Preview.tsx` and `NativePreview.tsx`, `Cli.tsx`; `panels/xterm-live.ts`, the live xterm the Terminal tab and the CLI screen share: its theme and key row; `api.ts` their routes, and their rules without React)


### src/web/develop/transcript/

The Develop page's conversation (docs/develop.md#transcript); the turn model itself is `src/web/develop/develop-turns.ts`, without React:
- `live.ts` (the session's history and its live run as raw events, `useTranscript`), `run-copy.ts` (a running turn as far as the page read it, kept to go on from, without React)
- `context.ts` (the shell's callbacks, keeping the reader's place when a fold opens)
- `Turn.tsx` (a turn: its summary line, changes card, footer, actions), `Steps.tsx` (the renderer for each tool by name)
- `EditTool.tsx`, `BashTool.tsx`, `LookTool.tsx`, `WebTool.tsx`, `TodoTool.tsx`, `ThinkingRow.tsx`, `AgentTool.tsx`, `McpTool.tsx`, `ApprovalCard.tsx`, `Markdown.tsx`, `Row.tsx`
- `picked.ts` (the Preview tab's `<picked-elements>` block read back out of a person's message, strictly; pure) with `PickedElements.tsx` (those elements as chips that open to their selector, page, box, text, styles and escaped HTML)
- `testing-streams.ts` (recorded Claude Code and Codex lines for the tests), `render.test.tsx`


### src/web/shell/

The unified shell (docs/unified-shell.md), what a browser gets at `/`, in one bundle with the old panel (`/classic`): a rail, one page, and a pane beside it. The older windows are drawn inside it through `PageContext`'s `embedded` (`src/web/page-context.ts`).

- `Shell.tsx` (the frame: the route in the fragment, the old panel's links, what the lists give the regions, the keys, dialogs and notices), `ConnectionLine.tsx` (the one line that says the page is cut off), `context.ts` (`useShell`, what a region reads and asks for), `route.ts` (routes, their fragments, the pane's tabs)
- `reads-once.ts` (what the lists are asked for around one moment, made one read) with `reads-once.test.ts`
- `shell-data.ts` (apps, agents, conversations with their stream, dashboards and the rail, read and kept fresh), `entries.tsx` (everything that can be opened as one list, and its icon)
- its rules without React: `shell-rules.ts` (marks, order, panes, old links, which address a frame can show), `search-rules.ts` (what Search lists)
- `Rail.tsx` with `RailMenu.tsx` (the row menu, long press, arrow keys), `All.tsx`, `Search.tsx`, `Pane.tsx` (tabs, drag edge), `AppView.tsx` (an app in a frame, or why not), `AppBar.tsx` (an app's own controls in the bar over it), `app-back.ts` (whether Back over an app closes what is open in it or leads to the place before: pure), `PageView.tsx` with `page-links.ts` (a published page beside a conversation: which link opens one, what a turn published), `AppFrame.tsx` (an installed package's frame: opening, renewal, what it says when it cannot), `ToolView.tsx` (the built-in tools and Settings with the props App.tsx gives them), `ShellPet.tsx` (the desk pet where the page has free floor)
- `Talk.tsx` (any conversation by its id: its stream, messages, record and rewind; without an id the start), `app-front.ts` (what an app beside a conversation shows, the words it brought, the page a card's link asked for, and its answers told back), `app-links.ts` (which app, and which page of it, a card's link leads to: pure), `TurnFailure.tsx` and `failure-words.ts` (how a turn that failed is told: the cause, the one thing that helps, the original folded), `EarlierChats.tsx` (what was asked in an app's own chat, to read, under the start beside the app), `WindowTop.tsx` (in the desktop client, the Space's name, Back and Forward level with the window's buttons) with `client-window.ts` (what the client says of its window) and `client-frames.ts` (the apps on another site whose frames it signs in), `ClientPlace.tsx` (the place of the desktop client's own settings in Settings) with `client-settings.ts` (their names, and where the client's view goes), `StartDevices.tsx` (a new Space's one offer to connect another device), `StartSetup.tsx` (the card on the start while nothing on its machine can answer) with `readiness.ts` (what the machine says of it, and the rows), `Start.tsx` (the start: who answers, the first message, App, Dashboard and Project), `StartPlace.tsx` with `start-rules.ts` (under its box: the project, a new one or another folder, and the machine), `ModelPill.tsx` (beside send: the model that answers by its name, and its effort) with `HarnessInstall.tsx` (in its menu: installing Claude Code, to run the API's models) and `runs-on.ts` (its row that says where a conversation with an app elsewhere runs), `TalkHead.tsx` (the title and its menu), `TalkMenu.tsx` (a menu with sub-menus, a search and its keys), `TalkComposer.tsx` (Develop's message box with one permission and one round button), `CodeTab.tsx` (Changes, Files, Terminal and Preview of a Develop session in the pane)
- `Work.tsx` (Progress, docs/work.md: what waits, runs and ended on every machine), `WorkAsk.tsx` (what one task asks, and the answer), `WorkLine.tsx` (what is asked in a line), `WorkSay.tsx` (a box for a sentence, typed or spoken), `work-rules.ts` (when a shown request is out of date, why an answer was not taken; pure) with `work-rules.test.ts`, and `work.css`
- `TalkTranscript.tsx` (the turns, the line of their work, follow and jump to newest), `TalkSteps.tsx` (the list of steps a turn wrote), `TalkBlocks.tsx` (a request to allow, a child conversation, a delivered result, an app to open; an agent's and an app's mark)
- `talk-part.ts` (which part of a transcript the page has, and how older and newer ones join it: pure) with `talk-part.test.ts`, `TalkOlder.tsx` (the line above the oldest turn that brings the ones before it)
- `talk-title.ts` (a title taken from a first message, cut to its first clause: pure), `talk-turns.ts` (how a turn is laid out: pure), `talk-seen.ts` (a turn seen only in part, on the page until the transcript tells it: pure), `talk-state.ts` (what the page knows beyond the list: runs begun here, ended turns, the queue, sending, a conversation's choices, words and hits handed over), `talk-live.ts` (hooks: transcript, running turn, a child's questions, level, models, background work), `talk-follow.ts` (where the reader is: follow the newest words, or stay on what is read)
- `Dashboard.tsx` (a dashboard and its editing), `BoardCard.tsx` (one card), `BoardAdd.tsx` (the Add list), `ShowCard.tsx` (a `[[show …]]` card in a conversation), `ComponentFrame.tsx` (a component's sandboxed frame), `BoardPage.tsx` (the cards on a page of fixed width that scrolls down) with `page-rules.ts` (its columns, and a canvas brought into them: pure), `BoardCanvas.tsx` (the cards on a canvas: pan, zoom) with `canvas-rules.ts` (its geometry: pure), `BoardCards.tsx` (what both share: the cards where they stand, moved, resized and removed), `BoardList.tsx` (the cards in one column where there is no room for columns), `follow.ts` (one pointer until it is let go), `board-data.ts` (reads, saves, the news), `board-rules.ts` (the order and a draft: pure)
- `ShellPage.tsx` (the page's entry: the shell once the interface document is known, drawn again with the defaults when it breaks) with `Guard.tsx` (the error boundary, also around each part)
- `interface-data.ts` (the interface document in this page, docs/interface.md: kept, read, changed, undone, its news and notice) with `interface-rules.ts` (reading it, what opens first, moving a part, what is told: pure)
- `start-session.ts` (the Develop session a first message in a project begins in, made once for a start)
- `above-keyboard.ts` (the height of a phone's keyboard, known before it opens: the start stands above it, a conversation's box goes there with the touch)
- `OnItsWay.tsx` (a message that has no answer yet, or one of a page that is gone, and what the person can do about it), `unsent.ts` (what the Space does not have yet, kept in this browser: a record per page, taken over when its page is gone), `kept.ts` (what a page that is gone left: whether it arrived, and sending it on a tap)
- `Parts.tsx` (what stands in the four places), `InterfaceNotice.tsx` (an agent's change with Undo, the line of `?interface=default`), `InterfaceSettings.tsx` (its rows in Settings, Appearance)
- `UpdatePill.tsx` (an update waits: restart the desktop client, or load a newer page) with `client-update.ts` (what the client says of its own) and `build-watch.ts` (whether the Server serves a newer page)
- `client-widgets.ts`: whether the client can put a widget on the phone's Home Screen, and the link that asks it to
- `AppMic.tsx` with `mic-grants.ts` (the microphone lent to a framed package the person allowed)
- `Permissions.tsx` with `perms-rules.ts` (Settings › Permissions; also in the older Settings)
- `shell.css`, `talk.css`, `board.css`, `perms.css`, `interface.css` (text size, spacing, the rail's side and edge, parts), `tools.css` (the built-in pages in the shell's look); `strings/` (each part's words, en and zh, merged into the panel's dictionary); `test-lists.ts` (small lists for the tests)

### src/web/assistant-widget/

The assistant on app pages (docs/assistant.md#routes), bundled at boot like the feedback button and served on the app's origin as `/_space/assistant.js` (the loader) and `/_space/assistant/main.js` (the drawer):

- `build.ts` (`buildAssistantScript()`: the two bundles with their etags; `main` gets only the panel strings its pieces read and the panel's chat rules from `panel-css.ts`) with `build.test.ts`, `panel-css.test.ts`; `virtual.d.ts` (the constant it defines for `main`)
- `loader.ts` (the small entry: reads `config`, registers the dock's `assistant` action, ⌘/Ctrl+J, fetches `main.js` on the first open) with `queue.ts` (`window.SpaceAssistant` and the calls made before the drawer is there) and `queue.test.ts`
- `main.ts` (the drawer's entry: the closed shadow root, theme and language, focus return), `App.tsx` (the drawer: header, context bar, messages with the panel's `RunSteps` and `ChatCards`, composer, the model menu), `widget.css`, `i18n.ts` (its own words in en/zh)
- `conversation.ts` (one conversation's turns over the assistant routes: send, steer, stop, retry, answers, restore) with `conversation.test.ts`
- `rules.ts` (pure: config and options read leniently, the page-context and attach rules, drafts, image limits, the chip and its menu, dictation into the box) with `rules.test.ts`
- `dictation.ts` (the microphone: live over the speech socket, else a clip to transcribe) with `dictation.test.ts`

### src/web/dock/

The one floating button that app-page widgets share (docs/feedback.md#one-button-for-every-widget): no script of its own, every widget's bundle imports it.

- `core.ts` (its rules without the DOM: the action contract, the primary action, one panel open at a time, the `window.__spaceDock` version check) with `core.test.ts`
- `dock.ts` (`spaceDock()`: the button and its satellites in a closed shadow root on `<space-dock>`, drag, dimming, full screen) with `dock.css`
- `page.ts` (the page's theme and language, the clamp and the kept position, `space-feedback.pos.<app>`)

### src/web/orders/

The Orders window, an agent command desk (docs/orders.md); the launcher opens `Orders.tsx` from `App.tsx`. What it shares with the Develop page stays in `src/web/`: `OrdersBits.tsx`, `orders-rules.ts` (it reads `orders-goal.ts` here), `run-options.ts`, `ChangesParts.tsx` with `changes-rules.ts`, and the chat's `ChatWork.tsx`.

- `Orders.tsx` (the Orders window, an agent command desk: what is open, the data it reads, the frame of three columns, the keys, the settings and the Team)
- `OrdersList.tsx` (its left column: the views, New order, search, the topics by needs you / working / ended with unread and their running delegations nested, the Open / Archived switch and Settings)
- `OrdersConversation.tsx` (its centre: a topic's conversation with its lead and its running turn, a delegation followed, the New order hero)
- `OrdersComposer.tsx` (the message box: To / Mode / Model / Effort / Permission pills, `/` and `@` menus, steer and queue, queued chips; the delegate's one-line box)
- `OrdersBoard.tsx` (the board: team strip and Needs you / Working / Done columns)
- `OrdersSchedules.tsx` (scheduled orders: proposal, form, list)
- `OrdersGoal.tsx` (a topic's goal: the band, its form, a round in the conversation)
- `OrdersRail.tsx` (its right rail: folding cards for the delegations, the orders and the topic)
- `OrdersWorktrees.tsx` (a topic's worktrees as a chip row under its title bar) with `WorktreePr.tsx` (a worktree's pull request as a chip: state, checks, refresh, sending the failing checks or review comments; no merge button)
- `OrdersGroup.tsx` (a group, docs/orders.md#groups: the person and several members in one conversation, `@` names in the box, the members in the rail, New group)
- `OrdersIssues.tsx` (a topic's GitHub issue as a link, New order's "From a GitHub issue" line, the watched repositories in Settings)
- `OrdersChanges.tsx` (a worktree's Changes, opened from its chip: files, hunks with line numbers, comments on lines, Send to agent) (its rules are `changes-rules.ts` in `src/web/`)
- `OrdersRace.tsx` (a topic's race: a row per racer, the racers' Changes, the files side by side, Pick) with `race-rules.ts` (its rules without React)
- `orders-schedule.ts` (a schedule's presets, zones and words)
- `orders-goal.ts` (a goal's view, draft and a round's words read back)


### src/web/remote-desktop/

The Remote Desktop window: another machine's screen in the panel (docs/desktop.md; its server side is `src/space/desktop/`). Named apart from the desktop client (`desktop/electron/`), which hosts the whole panel; the launcher opens `Desktop.tsx` from `App.tsx`.

- `Desktop.tsx` (the Remote Desktop window: another machine's screen; its data, requests and player) with `DesktopViews.tsx` (what it draws, props only: the home's machine cards and recent sessions, a session's stage, toolbar, menus and cards)
- `desktop-icons.tsx` (its line icons and the systems' glyphs)
- `desktop-rules.ts` (its rules without the DOM: a machine's state, end reasons, the recent list, the ⌘ mapping, the picture's size, the choices kept per machine)
- `desktop-player.ts` (WebCodecs or pictures to a canvas, input, acknowledgements)
- `desktop-preview.tsx` with `desktop-preview-client.tsx` and `desktop-preview-fixtures.ts` (local visual review with fixed data, `bun run preview:desktop`)

### src/web/app-bar/

The system bar over an app in the shell (docs/app-spec.md#the-system-bar). The shared `src/space/app-bar.ts` is what the app's page and the shell say to each other, whom a page answers, and the response of `/_space/bar.js`; `src/web/app-bar/bar.ts` is that script (folds the marked header, tells its controls, passes a press on), bundled by its `src/web/app-bar/build.ts`; the shell's side is `src/web/shell/AppBar.tsx`.

### src/web/talk/

`window.spaceTalk` on an app's page (docs/talks.md#on-the-page): `talk.ts` is the script behind `/_space/talk.js`, bundled by `build.ts`; the shell's side is in `src/web/shell/AppView.tsx`.

### src/web/ui-kit/kit.css

Space Tiles, the built-in apps' stylesheet (docs/ui-kit.md); `src/space/ui-kit.ts` serves it at `/_space/ui.css`, and the package gateway answers the same path.

### src/web/widgets/

The widget cards of the launcher's screens (docs/panel.md#widgets): `App.tsx` places `WidgetArea.tsx`, `Tiles.tsx` draws a card with `WidgetBlocks.tsx`, and the desktop client reads `widget-layout.ts` and `mono-accent.ts`.

- `WidgetArea.tsx` (a screen's widget area: cards placed in stepless rows, edit-mode handles, reorder, the layout toolbar and undo; shared with the widget preview) with `widget-layout.ts` (its arithmetic without the DOM: frames, rows, drags, snapping, align, split, the nearest classic size, rows per page; the iPhone client ports it)
- `WidgetBlocks.tsx` (a widget's blocks as a state card: hero, rows per size, formatting)
- `widget-interact.ts` (a card's chosen view and the action and refresh calls) with `widget-rules.ts` (the rules that need no browser: the spark's nearest point, pages, changed values, swipes)
- `widget-preview.tsx` with `widget-preview.css`, `widget-preview-fixtures.ts`, `widget-preview-app.tsx` (the page: its accent and the preset accents, the cards) and `widget-preview-client.tsx` (its script, mounting the real cards over the server's markup) (local visual review with fixed data, a Mono / Color card style switch, an opacity slider and an Edit toggle over an in-memory layout, `bun run preview:widgets`)
- `mono-accent.ts` (the mono widget style's accent: the stylesheet's `color-mix` arithmetic per card surface, for the tests and the preview; the style itself is a setting in `theme.ts`, `WidgetStyle`)

## Clients: desktop/ and mobile/

### desktop/electron/

The desktop client for macOS, Windows and Linux (docs/electron-desktop.md): Electron, TypeScript and React built by Bun.

The window is the Space's own page, the new shell, in a view of its session (docs/electron-desktop.md#a-space-with-the-new-shell), or for an older Space the web panel itself (`src/web`, bundled unchanged and served per Space on `aispace-ui://space-<id>/`, its requests answered by the Space through that Space's own cookie session) under a bar with the Space switcher, the Panel tab, and app tabs (WebContentsViews); around it the tray or menu bar icon, inbox notifications, Quick Chat, Quick Order (a screenshot order: `src/main/features/quick-order.ts`, `src/shared/quick-order.ts`, its box `src/renderer/quick-order/`, its screenshot editor `src/main/shot-editor.ts`, `src/shared/shot-editor.ts`, `src/renderer/shot-editor/`), the permission helper (macOS: `src/main/features/permission-helper.ts`, `src/main/permission-helper.ts`, `src/shared/permission-helper.ts`, `src/renderer/permission-helper/`), voice in any app, the floating ball and the desk pet.

- `src/core/` rules that need neither Electron nor a DOM (connections, URLs, checks, catalogue, deep links and the inbox, navigation, the first launch, the floating ball's and the desk pet's geometry, voice, core words)
- `src/shared/` the client's pure rules, `src/main/` the main process (`proxy.ts` the panel's requests, `spaces.ts` and `session-fetch.ts` the sessions, `monitor.ts` state and live counts, `views.ts` tabs and the new shell's view, `shell-page.ts` with `src/shared/shell-page.ts` what the client and that view tell each other, `app-frames.ts` with `src/shared/app-frames.ts` the sign-in of frames of apps on another site, `src/main/leave.ts` with `src/main/leave-dialog.ts` and `src/shared/leave.ts` the question before a page with unsaved changes is left, `out-of-sight.ts` where a test run's window stands, `local-space.ts` this computer's Space: the Server payload the client carries, checked, installed, upgraded, started, stopped and removed through its own installer and `space`, ownership by `space service info`, no Electron; `first-launch.ts` the first launch, `update/` the client's own update (download, each system's installer, the record of a hand-over, `begin.ts` the first thing a start does; the swap itself is `native/posix/swap.sh`), `features/` one file per feature with `ctx.ts` their contract, `drive/` what only test runs use: the driven flows of `--screenshot --drive=<flow>` (`flows.ts`, `shell.ts`, `builtins.ts`, `look.ts` (theme and language), `popups.ts`, `downloads.ts`, `settings.ts`, `screenshot.ts`, `helpers.ts`), the recorders `flicker.ts`, `flicker-settings.ts`, `bar-tint.ts`, `ball-flicker.ts` and `preview.ts`, the `--selftest` run `selftest.ts`, Live Desk's overlay pictures `livedesk-shots.ts`, and `selftest-hooks.ts`, the desktop self-test's reach into the features and `devDrive()`)
- `src/preload/`, `src/renderer/` (the window's page, `routes.tsx`)
- on a Linux phone (docs/electron-desktop.md#on-a-linux-phone): `src/main/linux/phone.ts` with `src/shared/linux-phone.ts` (what a phone is), `src/renderer/shell/Phone.tsx` with `phone.css` (its line and its sheet in place of the bar), `src/main/drive/phone.ts` (its driven flow)
- `dev/`, the developer harnesses against a stand-in Space: `fake-space.ts` (the stand-in, answered from fixtures) with `fake-shell.ts` (the new shell's conversations, dashboards and rail) and `fake-reads.ts` (what its other pages read once each), `fake-files.ts` (its download shapes), `fake-elsewhere.ts` (an app of another machine behind an access layer) and `fake-voice.ts` (its speech and capture routes); `stub-payload.ts` (a stand-in Server payload that installs nothing); `screenshots.ts` (every page and state, with driven flows) `ornament-shots.ts` (the desktop ornaments' states) and `livedesk-shots.ts` (Live Desk's overlay through a scripted session); `flicker.ts` (every change of page recorded frame by frame), `ball-flicker.ts` (the floating ball's dial opened and closed, recorded) and `bar-tint.ts` (the bar recorded with the page while an app turns its theme); `update-drive.ts` (a throwaway packaged Mac client updated for real, and what must not be installed), `lifecycle.ts` (a `--selftest` run: the window, tray, menus, links and second launches); `voice-drive.ts` (voice in any app driven with a WAV as the microphone); `desktop-selftest.ts` (the floating ball and the spoken note's key checked with real input) with `input/` (`macos.ts`, `x11.ts`, `windows.ps1`: that input and the window checks per system); `portal-check.ts` (the GlobalShortcuts code against the real xdg-desktop-portal on Linux) with `fake-portal.ts` (a stand-in desktop backend for it).

Each package carries the Server for its system and CPU in `resources/space/` (`package.ts`, docs/electron-desktop.md#this-computers-space).

It imports `src/web` where it lives.

How to add a feature: `desktop/electron/README.md`.

`bun run electron:install`, `electron:dev`, `electron:check`, `electron:shots`, `electron:package`; its tests also run in the root `bun test`, its typecheck only in `electron:check` (the root tsconfig excludes it).

Its downloads come from `release/electron.ts` (`bun release/electron.ts`, docs/release.md#ai-space-desktop).

**Checks.** A change under `desktop/electron/` also runs `bun run electron:install` (once) and `bun run electron:check` (its `bun test` has the root's test preload), its typecheck and tests with its own node_modules; CI also builds it and packages it unpacked on Linux, macOS and Windows (`bun release/electron.ts --dir`, which works on any one of them, and also builds the Server payload for this system and CPU and checks the packaged one against `payload.json` and the client's version).

### mobile/android/

The native Android client (mobile/android/README.md), the web shell with native parts around it, and a native launcher, ported from the iPhone client, for a Space without the shell: Kotlin and Jetpack Compose, one Gradle module `app`.

- `core/` (pure Kotlin, JVM-tested: the iPhone `Core/` and `Shared/` files, the Space API on OkHttp)
- `live/` (catalogue, settings, icons, backdrops, the stores of the Space's pages, the App Store and Shortcuts, Orders, Settings' gateway, status, account, tasks and packages, chat with its runs and watch stream, widget writes, agent states for the tiles' rings, terminal, and Remote Desktop with its `MediaCodec` decoder)
- `web/` (WebView sessions: the web shell, which is the main screen of a Space that has it (`core/ShellRules.kt`, `ui/shell/ShellView.kt`, `ui/shell/SpacesSheet.kt`), app tabs and the old panel, one `androidx.webkit` profile per Space so pages and native calls share one sign-in)
- `ui/` (Compose: theme with custom overrides, home with the library's kind chips and interactive widget cards, settings in the panel's sections (gateway, status, account, appearance), the Space's pages with the App Store, Shortcuts and the chat's model and permission picks and Markdown blocks, `orders/` (the Orders desk as a navigation stack), terminal, Remote Desktop, shell with the desk pet, the screenshot offer and the share screen)
- `widget/` (a Space's widgets on the phone's home screen: the `AppWidgetProvider`, its job, its `RemoteViews` and drawings; rules in `core/PhoneWidget*.kt`, requests in `live/PhoneWidgets.kt`, choosing one in `ui/shell/WidgetSetupActivity.kt`)
- `terminal/` (Termux's terminal emulator and view, Apache-2.0, vendored, with a session fed by the Space's socket).

`bun run android:test`, `android:build`; needs a JDK 17 and the Android SDK; outside `bun run check`, but `check.yml` runs `android:test`'s Gradle task.

**Checks.** A change under `mobile/android/` runs `bun run android:test` (a JDK 17 and the Android SDK).

### mobile/ios/

The native iPhone client (mobile/ios/README.md): the Space's web shell (`/next`) as the main screen in a WKWebView, with a native sheet for Spaces, Terminal and Remote Desktop over it (`Views/ShellView.swift`, `Views/SpacesSheet.swift`, `Core/ShellAddress.swift`, `Live/SpaceFronts.swift`). A Space from before the shell gets the SwiftUI launcher: pages swiped side by side (Home with the library of its catalogue and one search, then screens of its own, copied from the panel once and kept on the phone, then Settings in the panel's sections: the phone's display choices, the panel's themes with per-mode adjustments and theme files, the Space's default model, the built-in model gateway, status with the mesh, runtimes, speech and service controls, and the account's password and sessions), widget state cards, the Space's own pages drawn natively from its routes (inbox, chat, tasks, model and app usage, app models, events, packages with install, rollback, removal and connection management; a hub's peers' tasks), a native terminal (SwiftTerm over the terminal routes, on the Space's machine or a peer), a native Remote Desktop (VideoToolbox decoding, touch and trackpad input, a key row), the App Store (install, update, rebuild and uninstall from the app catalog, with the updates badge and Add App), Shortcuts (actions, recent runs, and the model's reading in universal search) and Orders (the command desk: topics, board, scheduled orders, a topic's conversation and composer, the rail as a sheet, settings and team), chat with per-turn model and permission, delegations, background work and restored runs, and app pages and the web panel in WKWebView. A widget of the Space can stand on the phone's own Home Screen.

- `AISpace/` (`AISpaceApp.swift` app, quick actions and `aispace://` links, `AppModel.swift` saved Spaces, sessions and link routing, `Shared/` Foundation and WebKit code the app, the share extension and the tests compile (connections and their store, the Space API and its models, the chat's stream, pictures and Markdown, the omnibox, inbox and desk-pet rules, the navigation policy, the cookie session), `Core/` Foundation-only catalogue decoding, search and omnibox contracts, host list and navigation rule, screens and their store, widget blocks, the stepless widget layout's rules and the card interactions' payloads (`WidgetLayout.swift` and `WidgetInteract.swift`, ports of src/web/widgets/widget-layout.ts and widget-interact.ts), the Space's settings and the shapes of its pages, cache, the terminal's key table (`TerminalKeys.swift`), the remote desktop's protocol, H.264 parsing, rules and input mapping (`Desktop*.swift`), the link that pairs with a Space and the tries over a weak network (`Pairing.swift`, `WeakNetwork.swift`), the command desk's shapes and rules (`Orders*.swift`, ports of src/web/orders-rules.ts and orders-schedule.ts), the Home Screen widget's rules and kept content (`PhoneWidget*.swift`), `Live/` the catalogue and settings loaders, native omnibox resolution/execution and voice capture, the stores of the Space's pages and icons, `Web/` web view sessions, `Views/` SwiftUI screens and the panel's theme tokens, `Resources/` mark, icon and strings)
- `AISpaceTests/` (swift-testing)
- `scripts/` (`test.sh` and a Mac Catalyst `build.sh` with `swiftc`, `swiftterm.sh` which fetches SwiftTerm's sources at a pinned commit into `build/deps`, `device.sh` which builds, re-signs and installs over the copy on a paired iPhone, `test-sim.sh` which runs the whole suite, UIKit tests included, on a Simulator, `icons.swift`)
- `project.yml` (XcodeGen spec of `AISpace.xcodeproj`, which is generated and git-ignored).

`bun run ios:test`, `ios:test:sim`, `ios:build`, `ios:xcode`, `ios:device`; the iPhone and Simulator builds need Xcode; outside `bun run check`.

**Checks.** A change under `mobile/ios/` also runs `bun run ios:test` and `bun run ios:build` on a Mac (the Command Line Tools suffice; `check.yml` runs both on macOS), and `bun run ios:test:sim` when it touches UIKit code (Xcode).

### mobile/ios/ShareExtension/

The system image share receiver: `ShareViewController.swift` reads one image from the share sheet and embeds the shared capture editor.

App Group drafts and device-only Keychain sessions are shared with the iPhone client; target/signing configuration lives in `mobile/ios/project.yml`.

### mobile/ios/WidgetExtension/

The Home Screen widget of the iPhone client (mobile/ios/README.md#home-screen-widgets): `SpaceWidget.swift` has the widget in its three sizes, its timeline and the action behind a check or a button. The rules, the content kept in the App Group, the reader, the widget's setting and the drawing are compiled from `mobile/ios/AISpace/` (`Core/PhoneWidget.swift`, `Core/PhoneWidgetStore.swift`, `Live/PhoneWidgetReader.swift`, `Live/PhoneWidgetIntent.swift`, `Views/PhoneWidgetView.swift`); the target's file list and signing are in `mobile/ios/project.yml`.

**Checks.** As for `mobile/ios/`, with a Simulator build: `build.sh` packages no extension.

## Top-level files

### .bun-version

The Bun the pipeline builds and ships with, and the oldest Bun the code must run on.

`@types/bun` is this version or newer: code may use a later API only behind a runtime check with a fallback for this version (as `src/space/terminal/pty.ts` still does for `Bun.Terminal`, which Bun 1.3.0 lacked).

### .env.example

Configuration template for `~/.ai-space/.env`.

### .gitignore

Global ignore rules.

### AGENTS.md

The agent working guide; it holds only what every task needs and points here.

### CLAUDE.md

Bun usage conventions.

### LICENSE

The Sustainable Use License 1.0, its terms verbatim.

`LICENSE-MIT` covers the files `NOTICE.md` lists (the app templates, the UI kit); `NOTICE.md` also holds the copyright line and the third-party licenses: add a line there with any third-party code.

`COMMERCIAL.md` says what needs a commercial license, `CONTRIBUTING.md` the terms of a contribution.

The Server archive (inside AI Space Desktop) carries the first four (`release/server.ts`).

### package.json

Scripts and dependencies; `bun.lock` is the lockfile.

### tsconfig.json

TypeScript configuration (strict, bundler mode, noEmit).

### ui-policy.json

Lintapple policy for the panel's rendered UI: the fonts and type sizes of docs/design-guidelines.md section 7, with reasoned exceptions for glyph icons and text-free switches.

# App specification

This document is the contract between ai-space and the apps that run inside it. It says what an app is, how it is laid out, what it declares in `space.yaml`, and what ai-space promises in return. Everything an app author (human or agent) needs to build a conforming app is here; the service design notes ([scheduler](scheduler.md), [storage](storage.md), [notify](notify.md)) explain how ai-space implements its side.

Spec version: `1`. An app states the version it targets with `spec: 1` at the top of `space.yaml`. Breaking changes bump the number; ai-space keeps accepting older versions for at least one release.

Time-related fields and behavior follow [Time and timezone conventions](time.md): distinguish instants from calendar dates, declare schedule zones, and use consistent user-timezone context across web, CLI and AI inputs. The document separates requirements for new work from existing implementation gaps.

Status: implemented except where the [status table](#implementation-status) at the end says otherwise. Still to come: the JSON Schema, `validate` and `/api/spec`, the managed blob API, and skills for scheduled agent tasks (skills are linked for hand-started sessions and indexed in an agent's chat prompt).

## What an app is

An app is the unit of ownership in ai-space. It is one directory, one git repository, one `space.yaml`, and it owns everything it contributes to the space:

- a **service** (optional): the app's own long-running process or HTTP server, with the page people open;
- **agents** (zero or more): chat identities backed by a session of one of the space's runtimes ([runtimes.md](runtimes.md)), configured with a prompt and a set of skills; the first one is who the person talks to about the app;
- **widgets** (zero or more): cards for the space's dashboards, fed by the app;
- **skills** (zero or more): project skills shipped in the repository, used by the app's agents;
- **tasks**: scheduled work the scheduler runs on the app's behalf;
- **storage**: databases and blob stores ai-space provisions for the app;
- **notify**: the chat channels the app may send notifications to.

The model is the Android one: the app declares its widgets and agents, ships them in its own repository, and the space's web UI lists, places and routes them. The UI is also where the app is used: its page opens inside the **shell** ([unified-shell.md](unified-shell.md)), under a header the shell draws, and the conversation with its agent opens beside it ([App pages](#app-pages)). Nothing in the space exists outside an app except the space's own services and the built-in Space agents (`space/assistant`, the default chat identity in the workspace root, along with `space/director`, `space/engineer` and `space/ui-fixer`); see [panel.md](panel.md).

Six rules apply to every app:

1. **One app, one repository.** The directory under `<workspace>/apps/` is a complete git repository that can be cloned, deployed and retired on its own. Apps never share files; shared things move down into ai-space (a Space service or a shared skill). The one exception is a **manifest-only app**: a directory holding nothing but `space.yaml` and its icon, used to put a link (a page, a tool elsewhere, a repository) on the panel. It has no code, so it needs no repository; the panel creates and deletes these.
2. **One name everywhere.** The app name is lowercase kebab-case (`[a-z0-9][a-z0-9._-]*`) and is the directory name, the repository name, the `name` in `space.yaml`, the systemd unit name and the data directory name. Pick it before creating anything; renaming touches all five.
3. **Configuration is environment.** Secrets and machine-specific values come from `<workspace>/.env` (shared) and the app's own `.env` (ignored by git). The repository only ever holds `.env.example`. ai-space hands provisioned values over through `space.env`.
4. **Listen on loopback.** A service binds `127.0.0.1` on the port given by `PORT`. Exposure to the outside is the space's job (tunnel, auth), never the app's.
5. **Declare, do not integrate.** Everything the app wants from ai-space is declared in `space.yaml`. The app does not import ai-space code and does not need to be written in TypeScript ([rust-apps.md](rust-apps.md) for one in Rust).
6. **Be honest.** Data an app cannot obtain is left empty or marked missing, never invented. Every record can answer "where from, when". History is appended, not rewritten. Widgets and agents inherit these three rules.

## Directory layout

```
<workspace>/apps/<name>/
├── space.yaml            the manifest; the only file ai-space reads
├── README.md             for users: what it is, how to use it
├── AGENTS.md             for agents and new maintainers: read first, then touch code
├── .env.example          every variable the app reads, with defaults, no real values
├── .gitignore            ignores .env, .env.*, data/, *.db (template below)
├── icon.svg              app icon shown by the panel (64x64 viewBox, rounded square)
├── src/                  the service, if any
├── agents/               one prompt file per agent (agents/<agent>.md)
├── widgets/              widget templates or static assets, if any
├── skills/               project skills, one directory each (skills/<skill>/SKILL.md)
└── prompts/              prompt files for scheduled agent tasks
```

Only `space.yaml` is mandatory. The other paths are conventions the manifest refers to; an app may point at different paths but should not.

Runtime state never lives in the app directory. ai-space keeps it under `<workspace>/data/<name>/`:

```
<workspace>/data/<name>/
├── main.db               provisioned SQLite database(s)
├── blobs/                provisioned filesystem blob store
└── space.env             generated variables the app loads (never edited by hand)
```

## The manifest: `space.yaml`

This is the active spec-1 contract. The separate [application package contract](app-packages.md) defines spec 2 and its implementation boundary; a legacy sync rejects spec 2 until package activation is supported.

The manifest is a YAML mapping. Parsing is strict: an unknown top-level key, a wrong type or a bad value rejects the whole app, so nothing partially applies. Inside a task, an unknown key (in the task, its `run`, `run.http` or `run.agent`), an `enabled` that is not a boolean (the task is off) and a `description` that is not a string are not applied and are logged at every sync as `[space] <app>: space.yaml: ...`; the app still loads. `${VAR}` and `${VAR:-default}` placeholders are resolved from `<workspace>/.env` and the process environment at service reconciliation time (`service.command` and `service.env` under `SPACE_SUPERVISOR=space`) and at task run time (`run.http` and `run.command`), rather than across all manifest fields at sync time.

### Top level

```yaml
spec: 1
name: my-app                       # required; must match the directory name
title: My App                      # display name; default: name
description: One sentence saying what the app does.
icon: icon.svg                     # path in the repo, an emoji or an http(s) URL; default: icon.svg if present
url: https://my-app.example.com    # public entry; the panel tile opens it
status: active                     # active (default) | paused | archived
repo: https://github.com/<owner>/my-app.git   # informative; set by new-app
i18n:                              # translations of the display text, by language tag (optional)
  zh: { title: 我的应用, description: 一句话说明这个应用做什么。 }
```

| Key | Type | Notes |
| --- | --- | --- |
| `spec` | int | Spec version. Missing means `1` while `1` is the only version. |
| `name` | string | App name, rule 2 above. Missing means the directory name. |
| `title` | string | Shown on the panel. An English product name; see [Display names](#display-names). |
| `description` | string | One sentence, shown on the panel card and to agents. |
| `icon` | string | Repository path to an SVG or PNG, a single emoji, or an http(s) URL. |
| `url` | string | Public entry URL; the panel shows a tile only for apps that have one. Widget and agent links are resolved relative to it. A `{lang}` placeholder in its query (`https://my-app.example.com/?lang={lang}`) is replaced by the panel's language when the tile is opened; without one the app sees only the browser's language. See [i18n](i18n.md#apps). An `{accent}` placeholder (`?lang={lang}&accent={accent}`) is replaced by the accent of the panel's theme in that browser, `<light>.<dark>` as six hex digits each; see [ui-kit](ui-kit.md#accent). A **path** (`/`, `/docs?lang={lang}`) means "my page, on the hostname the space assigns": it resolves to `https://<name>.<SPACE_DOMAIN><path>` on a space with a domain and to `http://127.0.0.1:<service.port><path>` on one without, so a public app writes `url: /` and is right on every machine; it needs a `service` with a `port`. See [router](router.md). An operator overrides either form per machine with `SPACE_APP_URL_<NAME>` in the workspace `.env` (the app name uppercased, `-` and `.` as `_`); an override without a query of its own keeps the manifest url's query, placeholders included, so `SPACE_APP_URL_TODO=https://todo.example.com` still opens `https://todo.example.com/?lang=zh&accent=…`. |
| `status` | enum | `paused` keeps the app listed but stops its tasks and service; `archived` hides it and stops everything. Storage is never dropped by a status change. |
| `repo` | string | The origin URL. |
| `i18n` | mapping | Translations of `title` and `description`, and by name of the agents', widgets', checks' and pets' text, keyed by language tag (`zh`, `zh-Hant`, `pt-BR`). The panel shows the reader's language when the manifest has it and the plain field otherwise; names are never translated. Only declared agent, widget, check and pet names may appear; the [assistant's presets](#assistant) are translated in their order. See [i18n](i18n.md). |

Sections: `service`, `agents`, `widgets`, `pets`, `skills`, `tasks`, `events`, `provides`, `storage`, `backup`, `model`, `speech`, `assistant`, `checks`, `notify`, `deploy`. Each is optional.

```yaml
i18n:
  zh:
    title: 笔记
    description: 个人笔记，带一个归档和检索的智能体。
    agents:
      librarian: { title: 图书管理员, description: 归档并查找笔记。 }
    widgets:
      recent: { title: 笔记 · 最近 }
```

### Display names

`name` is the identifier and never changes: layouts, peers, skills, tasks and data are keyed on it. `title` is only what people read, so it can be improved at any time. The plain `title` and `description` are English, because they are what a reader without a translation sees, what notifications are tagged with and what agents are told; every other language goes under `i18n:`.

| Entry | Convention | Examples |
| --- | --- | --- |
| App `title` | A short English product name in Title Case, one to three words. An existing brand keeps its spelling. "AI" is left out unless it is the subject: every app here uses AI. | `Notes`, `Market Calendar`, `PhotoPlay`, `AI Usage` |
| Agent `title` | Domain and role, unambiguous across the whole panel, where several apps each have an analyst or a curator. | `Notes Librarian`, `Stock Analyst`, `Graph Curator` |
| Widget `title` | The app's title, ` · ` (space, middle dot U+00B7, space), then what the card shows, in Title Case. | `Notes · Recent`, `Todo · Up Next` |

The library search reads the title and description in every language the manifest declares, and the id, so an app is found by its English name, its translated name or its `name` from any panel language ([i18n](i18n.md#search)).

### `service`

The app's own process, if it has one. Where the machine runs `SPACE_SUPERVISOR=space`, ai-space starts it as the user unit `space-<name>.service` (on macOS the LaunchAgent `space.<name>`), restarts it on failure, stops it when the app is paused, archived or uninstalled, and reads its log; elsewhere the operator's own unit runs it. ai-space checks its health either way. See [supervision](supervision.md).

```yaml
service:
  command: bun src/index.ts        # run from the app directory
  port: 8710                       # handed over as PORT; must be unique in the workspace
  health: /healthz                 # GET on 127.0.0.1:<port>; 200 = healthy; default: none
  env:                             # extra static variables; secrets go through ${VAR}
    LOG_LEVEL: info
```

Contract for the process:

- It reads `PORT`, binds `127.0.0.1:${PORT}` and nothing else.
- Its environment is, in increasing precedence: the app's `.env`, `<workspace>/data/<name>/space.env`, `service.env`, then the values ai-space sets (`PORT`, `SPACE_APP`, `SPACE_APP_DIR`, `SPACE_APP_DATA_DIR`, `SPACE_API_URL`, `SPACE_NAME`).
- It logs to stdout and stderr; under the space's supervision they go to the journal of its unit, on macOS to `<workspace>/logs/<name>/service.log` (`space logs <name>` either way).
- It answers `GET <health>` with 200 when it can serve requests. The panel shows the app as down otherwise.
- It exits on `SIGTERM` within 10 seconds.

Apps without a service (a pure agent app, a widget fed by a task) omit the section. Whether an app has a service is independent of whether it has a page (`url`): the panel lists every service under Services, and gives a tile only to apps with a `url`; see [panel](panel.md).

### `agents`

An agent is a chat identity: a runtime session started in the app's directory with a system prompt, a tool allow-list and a set of skills. Declaring one costs no code. The panel lists every agent of every app and opens a conversation with any of them. The runtime and tier are the space's choice: the chat menu offers every configured chat runtime, and a new chat without a pick starts on the app's panel override, the agent's `runtime`/`model`, the app's `model.default`, then the space's default, skipping a runtime the space lacks or that cannot chat ([panel.md](panel.md#agent-models)).

```yaml
agents:
  - name: assistant                # unique within the app; shown as my-app/assistant
    title: My App Assistant        # domain + role, see Display names
    description: Answers questions about this app's data and runs its maintenance.
    avatar: agents/assistant.svg   # default: the app icon
    runtime: claude                # optional: a runtime of the space (docs/runtimes.md); default: the space's choice
    model: junior                  # optional: a tier or runtime-specific model; default: the space's choice
    prompt: agents/assistant.md    # system prompt file, relative to the app directory
    cwd: .                         # session working directory, relative to the app directory
    tools:                         # what runs without asking the person; default: read-only tools
      - Read
      - Bash(bun src/cli.ts list *)   # a command of the app's own that only reads
    skills:
      - ./skills                   # every skill directory under skills/
      - ./skills/import-notes      # or a single one
      - space:keep                 # a shared skill ai-space provides
    memory: shared                 # shared (default: the workspace memory) | app | none; see Memory below
```

| Key | Notes |
| --- | --- |
| `name` | `[a-z0-9][a-z0-9-]*`. The agent's id is `<app>/<name>`. |
| `runtime` | Preferred runtime for a new chat, as configured in the space's `runtimes.yaml`. Leave it out unless the agent needs that runtime: the space picks one otherwise, and a runtime the space lacks is skipped. ai-space starts the runtime with the prompt, tools and skills mounted; the app never spawns it itself. |
| `prompt` | The system prompt. The app's `AGENTS.md` and `description` are appended so every agent knows the app it belongs to. |
| `tools` | What runs without asking, passed to Claude Code as its allow-list; at the default level the person is asked before anything else. Server-side only: the chat client cannot widen it. On Codex the chat's permission sandbox applies instead. |
| `skills` | App-local paths (`./...`) or shared skills (`space:<name>`). See [Skills](#skills). |
| `memory` | Which long-term memory directory each turn mounts: `shared` (the default) the workspace's, `app` the app's own, `none` nothing. See [Memory](#memory). |

**The order matters.** The first agent listed is the app's own: New conversation, in the header over the app, opens a conversation with it. Put the one that reads and changes the app's data first. An app that declares no agent still has one to talk to, `<app>/assistant`, which the space makes from the app's description, `AGENTS.md` and capabilities ([panel.md](panel.md#an-app-without-an-agent)).

**It works through the app's commands.** A conversation cannot press the page's buttons, so whatever the person may ask for there is a command of the app (`bun src/cli.ts list`, `show <id>`, `add …`) that the agent's prompt or skill describes, or for an app without agents its `AGENTS.md`. List in `tools` the commands that only read and those whose effect can be taken back; leave out the ones that cannot be undone, so that the person is asked first, and have the prompt wait for a yes as well, since `tools` does not hold on every runtime. Name exact commands: `Bash(bun *)` runs anything.

#### Memory

An agent keeps what it learns between conversations as plain Markdown files, which the person reads and corrects in Settings › Memory or with `space memory`. The agent's `memory:` key picks the directory each chat turn mounts:

| `memory` | Directory | Shared with |
| --- | --- | --- |
| `shared` (default) | `<workspace>/memory/` | every agent that keeps the default, plus Space Assistant and the Director |
| `app` | `<workspace>/data/<app>/memory/` | the app's agents with `memory: app` |
| `none` | nothing | |

An app's memory sits beside its data, not in its deployed tree (`apps/<app>/`, which a deploy replaces): a deploy leaves it alone, the app's [backup](#backup) snapshots it with the rest of `data/<app>/`, and the app's own service can read it as `$SPACE_APP_DATA_DIR/memory/`. The workspace memory is outside every app's data; ai-space's own `space` snapshot carries it ([backup.md](backup.md)), and it is the one memory that travels between machines ([below](#memory-on-several-machines)).

The directory holds one file per fact and an index generated from them:

```text
<dir>/MEMORY.md               <!-- Generated from each file's frontmatter (name, description, machine). … -->
                              - [Prefers Chinese](prefers-zh.md) — the language of answers
<dir>/prefers-zh.md           ---
                              name: Prefers Chinese
                              description: the language of answers
                              ---
                              Answer in Chinese. Why: said so on 2026-12-01; code and identifiers stay English.
<dir>/gpu.md                  ---
                              name: GPU
                              description: what runs on the card
                              machine: box
                              ---
                              …
<dir>/local/<fact>.md         a fact of this machine alone
```

`MEMORY.md` is never written by hand: before every turn, and after every write through the routes or the sync, `refreshIndex` (`memory.ts`) writes it from the files' frontmatter, one line per fact (`- [name](file) — description`, the first heading when there is no `name`), the facts of `local/` last. A fact whose `machine:` names another machine is left out of this machine's index and counted on one closing line with the machines' names (an agent reads such a file when it works on that machine). The routes refuse to write or delete `MEMORY.md`; a hand-written index from before is replaced on the next turn.

Every turn's system prompt gets a `--- Memory ---` section after the skills: where the directory is and who shares it, the rules for keeping it (one fact per file with a `name`/`description` frontmatter; `MEMORY.md` is generated, not written; for the workspace memory, which travels to every machine: a fact that names an absolute path, a port, a hostname, a service unit, hardware or a tool's version carries `machine: <name>` (the prompt names this machine), a fact without it is written machine-neutrally (`<workspace>/apps/x`) and names models by tier (basic, junior, intermediate), and a fact that must never leave the machine goes in `local/`; save what cannot be looked up again: what the person asks to remember, preferences, corrections, facts about their setup no file holds; not what the code, the files or the conversation already hold; update the file on the subject instead of adding a second; delete what turned out wrong; never secrets; check a memory against the current state before acting on it; write only inside the directory), then `MEMORY.md` itself, cut at **200 lines and 12,000 characters** with a line saying how long the whole index is. The directory is made on the first turn; an empty index is shown as "no memories yet". Because the index is in the system prompt, a turn after the memory changed starts without the prompt cache, and a [live process](runtimes.md#live-chat) restarts on its session.

What the runtime may do with the directory (`ChatTurn.addDirs`):

| Runtime | How | Writes in the read-only default | edit files | all permissions | plan |
| --- | --- | --- | --- | --- | --- |
| Claude Code | `--add-dir <dir>` and an `Edit(//<dir>/**)` allow rule (one-shot and live) | yes, without asking | yes | yes | no |
| Codex | `--add-dir <dir>` (one-shot) or a writable root (live), in the `workspace-write` sandbox only | no: the read-only sandbox writes nothing | yes | yes (no sandbox) | no |
| DeepSeek Harness, Antigravity CLI | not passed: the prompt names the directory | as the runtime's own sandbox allows | as the runtime's own sandbox allows | yes | no |

An agent that cannot write its memory in a turn is told to say what it would have saved. Reading the directory works everywhere: Codex's sandboxes read the whole disk, and Claude Code reads what `--add-dir` names.

The built-in agents: Space Assistant and the Director keep the workspace memory (they are the ones the person talks to); the Engineer, the Fix Engineer, the Page Editor, the Developer ([develop.md](develop.md#the-agent)), the Operator and the Platform Engineer ([ops.md](ops.md#the-agents)) keep none, since they work from a brief and what they learn about an app belongs in its `AGENTS.md`, where it travels with the source (`BUILTIN_MEMORY` in `src/space/agents/builtin.ts`). Scheduled agent tasks mount no memory.

The panel and the command reach the files through owner routes (`src/space/agents/memory-api.ts`):

```text
GET    /api/memory                         the scopes: shared, then each app whose agents keep memory: app or that has files
GET    /api/memory/shared                  its files (index first, local/ last): name, size, modifiedAt, title, description,
                                           machine, local, indexed (on this machine); this machine's name; the limits
GET    /api/memory/shared/:file            { name, text }; local%2F<name>.md for one of local/
PUT    /api/memory/shared/:file            { text }: the file written whole, at most 64 KB, then the index; not MEMORY.md
DELETE /api/memory/shared/:file            the file, then the index; not MEMORY.md
       /api/memory/apps/:app[/:file]       the same for an app's own memory
GET    /api/memory/sync                    on a hub: the sync with each peer, the files held back, the conflicts; elsewhere hub: false
POST   /api/memory/sync                    a round now, then the same
POST   /api/memory/sync/approve            { file }: the held-back versions of the file travel as they are
```

A file is a flat name ending in `.md` (letters, digits, `.`, `_`, `-`; no leading dot, no `..`), or such a name under `local/`, never another path; an entry that is a link or a directory (a `local/` that is a link too) is neither listed nor opened, so nothing outside the directory is reachable. The memory directory itself may be a link (to a synced folder, say). Settings › Memory shows each fact's `machine:` and opens `MEMORY.md` read-only.

##### Memory on several machines

Each machine keeps its own `<workspace>/memory/`; a fact learnt on one machine would otherwise be unknown on the others. The workspace memory is therefore the one narrow exception to "nothing is shared" between peers ([peers.md](peers.md#shape)): the hub (a Space that lists peers) keeps the merged copy in its own directory and brings each peer in line with it over the peer channel, never over git or ssh (a peer may have neither). An app's own memory stays on its machine, like the app. `src/space/agents/memory-sync.ts`:

- **The peer side** is four routes under the `memory` [scope](app-packages.md#peer-scopes): `GET /api/peer/memory` lists the facts with their sha256 (flat files only: never `MEMORY.md`, never `local/`), `GET /api/peer/memory/:file` reads one, `PUT /api/peer/memory/:file { text, base }` and `DELETE /api/peer/memory/:file?base=` change one only while its hash is still `base` (`""`: absent), else 409. After a change the peer writes its own index again. A peer that does not grant `memory` is listed as `not-granted`, an older one as `unsupported`; neither stops the others.
- **A round** runs on the hub every 30 s (the peers' refresh period), a few seconds after start, for every peer whose snapshot answers, one peer after the other; `space memory sync --now` runs one at once. Per file it compares three hashes: the peer's, the hub's and the one both had after the last round (kept per peer in `<workspace>/data/memory-sync.json`). One side changed: its version (or its deletion) goes to the other. Both changed alike: nothing. One changed and one deleted: the change wins. Both changed apart: **no merge**: the hub keeps its version under the name, the peer's goes in beside it as `<name>-<peer>.md` (then `-2`, …), both travel everywhere, and `GET /api/memory/sync` lists the conflict until the person merges and deletes the copy. A change the hub pulls in reaches the next peer in the same round and the earlier ones in the next, so a fact is on every machine within two rounds. A write that loses a race with an agent on the peer (409) is left for the next round.
- **Scope by fact.** No `machine:`: the fact holds everywhere, synced and indexed everywhere. `machine: <name>`: synced, indexed only on that machine (names compare without case; the name is `SPACE_NAME`, the one the hub lists the peer under). `local/`: never synced.
- **The check before a file travels** (`syncCheck`): a fact without `machine:` that names a home directory (`/home/…`, `/Users/…`), a loopback port (`127.0.0.1:<port>`, `localhost:<port>`), a systemd or LaunchAgent unit, or a machine the hub knows (its own name and its peers', three letters or more) is **held back**: it stays where it is and is listed under `held` with the reasons, for the person to fix (add `machine:`, or write it machine-neutrally) or approve as it is (`space memory approve FILE`, that version only: a later change is checked again). Anything that looks like a secret (a private key, `sk-…`, a GitHub or AWS or Slack token, a bearer token, `password:`/`token=`… with a value) is held back with `machine:` too.
- **History.** On the hub the directory is a git repository (made on the first round, `MEMORY.md` ignored); every round that changed it, the hub's own agents' edits included, is one commit (`memory sync: <peer> in N out M`), so any fact can be rolled back with git. No git on the PATH: no history, the sync goes on. The `space` [backup](backup.md) snapshots `<workspace>/memory/` whole on every machine, the history with it.

`MEMORY.md` is generated on each machine for that machine, so it never travels and is never a conflict.

The panel shows memory as a Settings section per scope, not inside an agent's view, because one memory is shared by several agents. Memory is part 5 of the development capabilities ([orders.md](orders.md#background-development-capabilities)). Where the shape came from (read, nothing copied): `stablyai/orca` (MIT), whose bots keep `MEMORY.md` as an index with details in one file per topic, never store secrets, load only the first 200 index lines per session and are told where their memory is: taken are the 200-line cap, the index plus files and the rules in the prompt; left out are its `SOUL.md` (an agent's manifest `prompt` already says who it is), its nightly model-run tidy-up with undo, its re-add guard and its `forget` command with provenance (each needs a scheduled model run or a history store; a tidy-up could come later as a scheduler task). `earendil-works/pi` (MIT) loads context files into named prompt sections that carry their path: taken is one named section that states its path; left out are the ancestor walk and extensions (an agent's directory is fixed by its manifest). The plain-file convention of an index line per memory pointing at one Markdown file per fact, as Claude Code's own memory directories keep it, gave the directory's shape and the frontmatter.

Verified: the routes, the path guards, the prompt section and the arguments each runtime gets, by tests beside the code; Claude Code writing the mounted directory in the read-only default and being refused its working directory, by hand; Settings › Memory on an isolated Server (list, open, edit, add, delete, switch scope; both widths, languages and themes). Not verified: Codex writing the directory (its sandbox could not start where this was built), DeepSeek Harness and Antigravity CLI, a model's use of its memory over several conversations and the desktop and phone clients. The sync between machines (`memory-sync.test.ts`: stub peers behind the real peer handlers and connection scope check, temporary directories, conflicts, deletions, held-back files, approvals, races, restarts, git history) and the generated index per machine are verified by tests only, not yet between real machines; the read-only generated index and the `machine:` line in Settings › Memory on an isolated Server (1440 English light, 375 Chinese dark).

Scheduled agent runs are not agents. They are tasks with an `agent` target (see [`tasks`](#tasks)); a task may reuse a declared agent's configuration with `run: { agent: { use: assistant, prompt: prompts/daily.md } }` (what `use` takes is under [`tasks`](#tasks)).

### `widgets`

A widget is a card that belongs to one app, shown on the space's dashboards ([dashboards.md](dashboards.md)) and the classic panel's home. Two forms exist. The `items` form hands the panel a list and the panel renders it in the house style, so every widget looks the same and works on every screen. The `embed` form gives the app a rectangle to draw in when a list is not enough.

```yaml
widgets:
  - name: latest                   # unique within the app
    title: My App · Latest         # card title; default: app title
    kind: items                    # items (default) | embed
    source: /api/widget            # path on the app's service, or a full URL
    link: /#latest                 # "view all" target, relative to the app's public URL; default: the app
    size: 1x1                      # columns x rows: 1x1 (default), 2x1, 1x2, 2x2; the person may resize the card
    refresh: 60s                   # how often the panel re-fetches; default 60s, minimum 15s
```

Contract for `kind: items`. `GET <source>` returns:

```json
{ "ok": true, "items": [ { "text": "…", "url": "https://…", "time": "2026-09-04T09:00:00Z" } ] }
```

`text` is required; `url` and `time` (ISO 8601) are optional and the panel renders relative time. On failure the app returns `{ "ok": false, "error": "…" }` and the panel shows the error as is. The panel fetches through ai-space (`/api/widgets`), caches for `refresh`, and only ever calls URLs that a manifest declares, so `source` may be a loopback address and is never sent to the browser. A path `source` needs a `service` to attach to; an app without one gives a full URL.

#### Blocks: a state card instead of a list

A list puts every app's card in the same shape, and a card about one thing (today's spend, the market's mood) reads better as a number, a scale or a chart. The same `items` response may carry `blocks`: structured values the panel draws in the house style. `items` stays required and stays meaningful, because a panel or a peer running an older ai-space ignores `blocks` and shows the list.

```json
{
  "ok": true,
  "items": [ { "text": "Today · $11.02 · 14.6M tokens" } ],
  "asOf": "2026-10-08T01:20:32Z",
  "staleAfter": 1800,
  "blocks": [
    { "type": "metric", "label": { "en": "Today", "zh": "今日费用" }, "value": 11.02, "format": "currency", "currency": "USD",
      "delta": { "value": -12.5, "format": "percent", "label": { "en": "vs 7-day avg", "zh": "较 7 日均值" } }, "url": "/?range=today" },
    { "type": "trend", "label": { "en": "Last 7 days", "zh": "近 7 天" }, "style": "bar", "format": "currency",
      "points": [ { "t": "2026-10-02", "v": 92.1 }, { "t": "2026-10-03", "v": null } ] },
    { "type": "progress", "label": { "en": "Codex week", "zh": "Codex 周额度" }, "value": 27, "max": 100, "format": "percent",
      "caption": { "en": "27% used · resets Mon", "zh": "已用 27% · 周一重置" }, "tone": "neutral" }
  ]
}
```

Blocks are ordered by importance. The first is the card's hero, drawn large; the rest are drawn as compact rows, as many as the card's size holds (about 2 on a 1x1, 4 beside the hero on a 2x1, 6 on a 1x2, 10 on a 2x2). A larger card therefore shows more, laid out differently, not the same rows stretched. At most 12 blocks are kept.

Fields every block may carry: `label` (required), `caption` (a short line under the value: what it counts, over which range), `url` (opens on a click, relative to the app's public URL like `link`), `tone` (`positive`, `negative`, `warning`, `neutral`; the panel maps it to its own success, danger and warning colors and never uses a gradient). Text fields take a string or a map by language tag (`{ "en": "…", "zh": "…" }`); the panel picks the reader's language, then `en`, then any.

| `type` | Fields | Drawn as |
| --- | --- | --- |
| `metric` | `value` (number or `null`), `format`, `currency`, `decimals`, `unit`, `display`, `delta: { value, format, unit, label, tone }` | A number with its unit and an optional change. |
| `trend` | `points: [{ t, v }]` (ISO date or time, number or `null`; at most 90, oldest first), `style` (`line` or `bar`), `format`, `currency`, `unit`, `signed` | A sparkline or bars; `signed: true` colors bars by sign around a zero line. The latest non-null point is the value shown. |
| `progress` | `value` (number or `null`), `max`, `format`, `currency`, `unit`, `display` | A bar from 0 to `max`. Say in `label` or `caption` whether it counts used or remaining. |
| `gauge` | `value` (number or `null`), `min`, `max`, `zones: [{ to, tone, label }]`, `display` | A scale with a marker, zones colored by tone (fear and greed, a temperature). |
| `status` | `value` (text), `time` (ISO 8601) | A dot in the block's tone, a word and when it happened. |
| `tanks` | `tanks: [{ label, value, max, display, tone, url }]` (1 to 3; `value` a number or `null`, `max` above 0, 100 by default) | Upright cylinders side by side, each filled to `value / max` in its `tone` (the accent without one) and spilling over the rim past `max`, with its label and a short value under it: `display`, else the share of `max` in percent. For a few things each measured against its own limit, such as accounts against a storage quota; as the hero of a card without rows it spans the whole card. |

`format` is `number` (default), `compact` (14.6M), `currency` (`currency` is an ISO code, USD by default) or `percent` (the value is already in percent: `27` is 27%). `decimals` fixes the fraction digits. `display` replaces the formatted value with the app's own text when a number alone would mislead. The panel formats numbers in the reader's language.

Honesty applies to every block. A value the app could not obtain is `null` and the panel shows it as missing; a series has the points the app recorded and no others, a missing day is `null` and never interpolated. `asOf` (ISO 8601) says when the data was produced; with `staleAfter` (seconds) the panel marks the card as out of date once `asOf` is older than that. The panel never parses numbers out of `text`.

#### Views, copy and actions

The same `items` response may also let a reader switch what a card shows, copy a block's text, and write back to the app. Everything here is optional and additive: an older panel or peer ignores the fields and shows `blocks` or `items`. The manifest does not change.

**Views** are a read-only switch inside a card, such as today, 7 days and 30 days:

```json
{
  "ok": true,
  "items": [ … ],
  "blocks": [ … ],
  "views": [
    { "id": "today", "label": { "en": "Today", "zh": "今日" }, "blocks": [ … ] },
    { "id": "7d",    "label": { "en": "7 days", "zh": "7 天" }, "blocks": [ … ] }
  ]
}
```

A payload has 2 to 4 views; with fewer than two valid ones the field is dropped. `id` matches `^[a-z0-9][a-z0-9_-]{0,31}$` and is unique, `label` is block text and required, and `blocks` follow the rules of the top-level `blocks` (at most 12, sanitized and linked the same way); a view without a valid block is dropped. `blocks` stays and equals the first view's, for a panel that does not know views. The panel draws a small segmented control under the card's head; the first view is the default, the reader's choice is remembered per widget in the browser, and the chosen view's first block is the hero.

**Copy.** Any block may carry `"copy": "<text>"` (1 to 8000 characters, not localized). The panel shows a copy control on that block (on hover or focus with a mouse, always on a touch screen); a click copies the text and confirms in place. A block with both `copy` and `url` keeps both, and the copy control does not follow the link.

**Actions** write back to the app. They are declared in the payload and sent to the widget's own `source` by POST; ai-space only calls the declared `source`, and only with an action id that the widget's latest payload declared. A block carries at most one:

```json
{ "type": "status", "label": "Buy milk", "value": "today",
  "action": { "id": "done:42", "kind": "check", "label": { "en": "Mark done", "zh": "标记完成" } } }
```

and the card at most three:

```json
"actions": [
  { "id": "add",   "kind": "input",  "label": { "en": "Add", "zh": "添加" },
    "placeholder": { "en": "Add a task…", "zh": "添加待办…" } },
  { "id": "rerun", "kind": "button", "label": { "en": "Run now", "zh": "立即检查" },
    "confirm": { "en": "Run all checks now?", "zh": "现在运行全部检查？" } }
]
```

`id` is 1 to 128 characters of `[A-Za-z0-9._:-]`, and the app puts whatever it needs into it (`done:42`). Ids are unique within the payload: a repeated id is dropped, except that the same action (same id and kind) may appear again in another view, since the top-level `blocks` repeat the first view's. `kind` is `check` or `button` on a block, `input` or `button` on the card, with at most one `input`. `label` is required: it is the control's accessible name, and a `check` shows it as a tooltip. `placeholder` belongs to an `input`. With `confirm` (block text) the panel asks in the card before sending. A `check` is a round checkbox at the start of the block in place of the status dot, a block `button` a small pill at its end, and the card's actions sit in its footer: the `input` as a text field with a send button, the buttons as pills.

What the app receives: `POST <source>` with `content-type: application/json` and `x-space-widget-action: 1`, body `{ "action": "<id>", "value": "<text>" }`; `value` comes only with an `input`, trimmed, 1 to 2000 characters. ai-space waits 8 seconds. The app answers `{ "ok": true, "message": <block text, optional> }` or `{ "ok": false, "error": "<text>" }`, with any HTTP status; an id it does not know is `{ "ok": false, "error": "unknown action" }`. Make actions idempotent where possible: marking a finished task finished again is `ok: true`. On success ai-space drops the widget's cache and reads the source again, so the card shows the new state at once, with the app's `message` in a line at its bottom; on failure the card shows the error there, keeps what the person typed, and unticks an optimistic `check`. The panel sends one action at a time per card. Actions on a peer's widget are not forwarded: the hub strips `actions` and every `action` from a peer's cards (views and copy pass through).

A local card with `asOf` also refreshes on demand: its time in the head is a button that drops the cached payload and reads the source again.

Contract for `kind: embed`. `source` is a page the app serves; the panel loads it in a sandboxed iframe of the declared size, in the viewer's theme and language (the page receives `?theme=light|dark&lang=<tag>`, `lang` being the panel's language such as `en` or `zh`; a page may ignore it). ai-space proxies the page (`/api/widgets/:app/:name/embed`), so it must be self-contained: inline styles and scripts, or absolute public URLs. It must work without cookies and without a public origin.

### `pets`

**Not shown at present.** The web panel's pet menu lists only the pets bundled with it (Claude at present), not the ones apps offer; the `pets:` section is still read and `/api/pets` still lists what apps declare, so a manifest with it stays valid.

A desk pet walks along the bottom of the panel's page, on every screen. The panel has one of its own (Claude); an app can offer more, and through a mood it can make the pet show how the app sees the world: lie down when all is well, sit up when something is off. The operator picks one pet in Settings → General. The panel draws and moves the pet with its own code: the app supplies a picture and a few words of state, and nothing from the app runs in the page.

```yaml
pets:
  - name: dog                      # unique within the app; the panel's id is <app>/<name>
    title: Dog                     # shown in the pet menu; translate it under i18n.<lang>.pets.<name>.title
    sheet: /pets/dog.png           # path on the app's service, or an https URL; PNG, WebP or GIF, at most 2 MB
    grid: 4x4                      # cells across x down the sheet, each at most 16; all cells the same size
    width: 80                      # width on the page in CSS pixels, 24-160; default 70
    pixelated: true                # draw without smoothing (pixel art); default false
    animations:                    # by name: row (from 0), frames (from the left), ms for one loop,
                                   #   pause: ms the first cell is held after each loop, 0-10000; default 0
      walk: { row: 0, frames: 4, ms: 560 }   # required, facing right; mirrored for walking left
      lie: { row: 1, frames: 2, ms: 2400 }
      sit: { row: 2, frames: 2, ms: 1400 }
      bark: { row: 3, frames: 4, ms: 900, pause: 1100 }   # a burst of barks, a rest, again
    rest: lie                      # the animation it rests in while no mood is known; default the first after walk
    mood: /api/pets/dog/mood       # optional: path on the service, or an https URL
    refresh: 30s                   # how often the mood is read; default 30s, minimum 15s
```

The pet walks to a random spot, rests a while, and walks again; resting facing left after a walk to the left, the sheet is mirrored. With an animation named `jump`, a click plays it once. An animation with a `pause` plays its loop, then holds the first cell for `pause` before the next loop (so the first cell should be the quiet pose); the bubble gives a small hop as each loop starts. An older panel refuses a `pause` key and with it the whole pet, so an app adds it only once the panels it serves understand it.

Contract for `mood`. `GET <mood>` returns:

```json
{ "ok": true, "animation": "bark", "move": "stay", "say": { "en": "Woof! seoul: api-center down", "zh": "汪汪！seoul：api-center 不可用" }, "link": "https://ops.example.com/#incidents", "asOf": "2026-10-21T08:40:00Z" }
```

`animation` must be one the pet declares other than `walk`; it is what the pet rests in. `move` is `roam` (default: it still wanders between rests, and rests longer than a pet without a mood) or `stay` (it walks to the bottom-right corner of the page, clear of the dock, and rests there facing into the page; it follows the corner when the window is resized). `say` is a short line in a bubble over the pet, a string or a map by language tag, at most 80 characters; the bubble shows at once when the line changes, then comes and goes (6 seconds shown, 14 hidden) and shows while the pointer is on the pet; absent means the pet says nothing. `link` is where a click on the pet goes (in a new tab), resolved against the app's `url` like a widget's `link`; only http(s) passes. Any other field is dropped. A failed read, `{ "ok": false }` or an animation the pet does not declare leaves the pet resting in `rest`; the panel never invents a mood.

ai-space reads the sheet and the mood (`/api/pets`, `/api/pets/:app/:name/sheet`, `/api/pets/:app/:name/mood`), so both may be loopback addresses and never reach the browser. It caches the sheet for an hour and the mood for `refresh`, and only ever calls URLs a manifest declares. A path needs a `service`. Pets are local to a machine: a hub does not list its peers' pets. Package (spec 2) manifests do not take `pets` yet.

#### Space mood

The pets that come with ai-space (the panel's Claude, and the same Claude in the desktop and iPhone clients) show the Space itself rather than one app. ai-space works the mood out from what it already holds, and the clients only read it: `GET /api/pets/mood` (the panel's session, like `/api/pets`; `src/space/panel/mood.ts`) returns

```json
{ "ok": true, "state": "waiting", "reason": "approval", "move": "stay", "say": { "en": "Planner is waiting for you", "zh": "规划师 在等你" }, "open": { "kind": "chat", "agent": "ai-todo/planner" }, "counts": { "running": 2, "waiting": 1, "failed": 0, "unread": 3, "alerts": 0, "feedback": 0, "problems": 0 }, "agents": { "ai-todo/planner": "waiting", "space/director": "working" }, "asOf": "2026-11-13T10:00:00.000Z" }
```

The first rule that holds sets it:

| `state` | When | `move` | `open` |
| --- | --- | --- | --- |
| `waiting` (`reason: approval`) | a running agent turn waits on an approval request or a question | `stay` | that agent's chat |
| `error` | a turn failed or timed out in the last 10 minutes, and that agent has not run since | `stay` | that agent's chat |
| `working` | agent turns are running (a background turn counts) | `roam` | the newest one's chat |
| `done` | a turn ended well in the last minute | `roam` | that agent's chat |
| `error` (`reason: problem`) | the Space's watch has a problem open, here or on a peer, that the person does not ignore ([ops.md](ops.md)) | `stay` | none |
| `waiting` (`reason: inbox`) | the inbox has unread `alert` or `warn` threads, not done, that had news in the last 24 hours | `roam` | the inbox |
| `waiting` (`reason: feedback`) | a Fix this request waits on the person (`later` or `review`, [feedback.md](feedback.md)) | `roam` | none |
| `sleep` | no turn started or ended for two hours | `stay` | none |
| `idle` | otherwise | `roam` | none |

Plain unread notifications (`info`, `success`, `report`) do not make the pet wait: an inbox fed by news and reports is rarely empty, and a pet that always waits says nothing. `counts.unread` still reports every unread thread. `say` names the agent by its title (in Chinese when the manifest translates it) or counts them ("2 agents are working"); `idle` and `sleep` say nothing. A read is served again for 3 seconds, except `agents`: each agent with a turn running, by `<app>/<agent>`, `working`, or `waiting` when one of its turns waits on the person (waiting wins), read fresh on every request from memory; the panel draws it as a ring on the agent's tile ([panel.md](panel.md#agent-state)). It came later than the rest: a client that does not know it ignores it, and an older Space leaves it out. The turns are this machine's: a hub's mood does not include work running on its peers. The problems are its peers' too. Each client maps the state onto its pet's animations; for Claude (12 × 5 sheet: walk, sleep, look, hop, jump) the table is the same everywhere (`src/web/Pet.tsx` `CLAUDE.moods`, `mobile/ios/AISpace/Shared/PetRules.swift`, `desktop/electron/src/core/pet.ts`); the dog (12 × 4: walk, lie, sit, bark) is in the panel only (`DOG.moods`):

| `state` | Claude rests in | played once as it begins | The dog |
| --- | --- | --- | --- |
| `working` | look | | sit |
| `waiting` | hop while it stays, look while it roams | | bark while it stays, sit while it roams |
| `error` | look | | bark |
| `done` | look | jump (the spin) | sit, one bark first |
| `sleep` | sleep | | lie |
| `idle` | look, sleep or hop at random, as without a mood | | lie or sit at random |

A click opens `open` (the panel's chat or inbox window; the clients' own pages), else the pet jumps, or barks.

### `skills`

Skills are instructions a runtime loads for a session. They follow the Claude Code skill format: one directory per skill with a `SKILL.md` whose frontmatter carries `name`, `description` (including the trigger phrases, in whatever language the user speaks), optional `argument-hint`, `allowed-tools` and `user-invocable`.

Two homes:

- **App skills** live in the app repository under `skills/<skill>/SKILL.md`. They ship with the app and are private to it. Declare them on the agents that use them; the top-level `skills:` section is currently accepted as a reserved no-op (scheduled-task skill mounting is not yet wired).
- **Shared skills** live in ai-space under `skills/<skill>/` and are referenced as `space:<skill>`. A skill becomes shared when it is about the space itself or many apps need it.
- **Another app's skill** is referenced as `<app>:<skill>`: the skill of that name in the other app's `skills/` (or `.claude/skills/`). This is how an agent uses a neighbour's workflow (market-infer's analyst searches whymove's news with `whymove:news-search`) without copying it; the skill stays with the app that owns the data it reads. It must be portable in the sense below, since it runs from the other app's directory.

An agent's list takes `./skills` (every skill under it), `./skills/<skill>` (one), `space:<skill>` and `<app>:<skill>`. A reference that resolves to nothing on this space (an app not installed, a skill dropped) does not stop the agent; its prompt says the skill is not available.

```yaml
skills:
  - path: skills/import-notes      # accepted as a reserved no-op; agents reference skills directly
```

**A skill is portable.** The same file runs on the host in a scheduled agent session, in a session an operator starts by hand in the workspace, and on a development machine that reaches the host over ssh, so it never hardcodes a machine: no hostname, IP address, ssh alias, home directory, absolute path outside the workspace, or environment marker of its own (a `PROD=1` that only one machine sets) to tell those places apart. It reads paths from the variables ai-space hands the app (`SPACE_APP_DIR`, `SPACE_APP_DATA_DIR`, `DATABASE_URL` / `DATABASE_URL_<NAME>`, `BLOB_URL`; on the host they are in `data/<app>/space.env` and printed by `bun src/index.ts env <app>`), the API from `SPACE_API_URL`, and where it is running from the workspace `AGENTS.md`, whose "This machine" section names the host, user and workspace. A skill that must reach another machine takes that host from the operator's notes there (`AGENTS.local.md`) or asks, and says in its text that it does. The test is that moving the app to another host changes nothing in the skill. The same holds for agent prompts and task prompts. [machines.md](machines.md) has the reasoning, a locator-script pattern and the pitfalls.

When ai-space starts an agent's chat turn it resolves the agent's skills and appends them to the system prompt as an index: each skill's name, owner, `description` and the absolute path of its `SKILL.md`, with the instruction to read the file when a request matches (`resolveAgentSkills` in `src/space/skills.ts`). The index works the same on every runtime, which a runtime's own skill directory would not (Codex looks in `.agents/skills/`, Claude Code in `.claude/skills/`, and neither reaches another app's directory), and it costs a few lines per skill rather than the skills' full text. Apps do not commit `.claude/` or `.agents/`; the runtime layout is ai-space's concern, so switching runtimes changes nothing in the app.

Sessions a person starts by hand in the workspace get everything: ai-space keeps `<workspace>/.claude/skills/` (Claude Code) and `<workspace>/.agents/skills/` (Codex), each holding one link per shared skill and per app skill (from `skills/`, or an app's own `.claude/skills/` when that is where they are), refreshed on boot, on `init` and on every `POST /api/apps/sync`. A skill keeps its directory name; when an app's skill has the name of a shared skill or of an earlier app's, it is linked as `<app>-<skill>` and the boot log says so. So `claude` run in `~/.ai-space` (or any app directory under it) and `codex` run in `~/.ai-space` list every skill the space knows, and a skill an app adds appears at the next sync. Such a session also reads the workspace's `AGENTS.md` (generated by ai-space: which machine this is, the layout, the running service and its API, the rules, then the operator's notes from `AGENTS.local.md`; `CLAUDE.md` is a link to it), on top of the app's own.

#### Runtime skill directories

The app and shared `skills/` directories above hold the source files. For automatic discovery, each runtime uses its own directories:

| Runtime | Project directory | User-wide directory |
| --- | --- | --- |
| Codex | `<project>/.agents/skills/<skill>/SKILL.md` | `~/.agents/skills/<skill>/SKILL.md` |
| Claude Code | `<project>/.claude/skills/<skill>/SKILL.md` | `~/.claude/skills/<skill>/SKILL.md` |

User-wide means all projects for the current OS user on that machine. Codex scans `.agents/skills/` from the current working directory up to the Git repository root. Claude Code also supports nested `<subdir>/.claude/skills/` directories for work in that subtree. Both runtimes support symlinked skill folders, so the same source skill can be exposed to both without maintaining duplicate copies. See the official [Codex skill directory reference](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills) and [Claude Code skill directory reference](https://code.claude.com/docs/en/skills#choose-where-skills-load).

For example, a source file at `skills/notify/SKILL.md` can be exposed through `.agents/skills/notify -> ../../skills/notify` for Codex and `.claude/skills/notify -> ../../skills/notify` for Claude Code. The plain `skills/` source directory alone is not either runtime's default project discovery directory.

ai-space creates the workspace's links in both directories, `<workspace>/.claude/skills/` and `<workspace>/.agents/skills/`. Space Assistant and the Director run in the workspace itself, so their chats on Codex see them as those on Claude Code do. The workspace defaults to `~/.ai-space`, so these links are distinct from the user's global `~/.claude/skills/` and `~/.agents/skills/` directories. Installing a skill also does not start its app or establish a connection to the app's service.

### `tasks`

Scheduled work. The full reference is in [scheduler.md](scheduler.md); the shape is:

```yaml
tasks:
  - name: refresh
    every: 30m
    timeout: 10m
    run:
      http: { method: POST, url: "http://127.0.0.1:${PORT}/jobs/refresh" }
  - name: daily-digest
    schedule: "30 14 * * *"
    timezone: UTC
    run:
      agent: { runtime: claude, prompt: prompts/daily-digest.md, model: sonnet }
  - name: nightly-export
    schedule: "0 3 * * *"
    run:
      command: "bun scripts/export.ts"
  - name: index
    triggers: [{ event: feed/item.added, filter: { kind: video }, debounce: 5m, maxWait: 30m }]
    run:
      http: { method: POST, url: "http://127.0.0.1:${PORT}/jobs/index" }
```

At most one of `at` / `every` / `schedule`, and/or `triggers` (events other apps publish with `POST /api/events`; a task with only triggers has no clock; `debounce` waits for a quiet period after the last matching event, `maxWait`, default twice the `debounce`, caps the wait from the first one), and exactly one of `run.http` / `run.command` / `run.agent` per task. `run.agent` takes `runtime`, `prompt`, `model`, and optionally `permissionMode` (`acceptEdits`, `bypassPermissions`, `plan`) and `tools` (auto-approved tools; a Codex runtime refuses a tool list and takes only `permissionMode`); without them the run is read-only. `run.agent.use` names an agent of the same manifest's `agents:` and takes its `runtime`, `model` and `tools` as defaults; a field the task writes itself (and a task-level `model:`) wins, and a `use` that names no declared agent is a manifest error. The task still needs its own `prompt`; the agent's prompt, `cwd`, `skills` and `memory` are not taken, and an agent has no `permissionMode` to give. `bypassPermissions` lets the agent run any command as the space's user, so it belongs only on a task whose prompt the app controls. Commands and agent runs execute in the app directory with the app's environment (`.env` and `space.env` merged). Real cron expressions live only here, never in a machine's crontab.

### `events` and `provides`

What the app tells other apps and what it does for them ([events.md](events.md)). Tasks are one way to consume an event (`tasks[].triggers`); `events.consumes` adds the other two and can also name a task.

```yaml
events:
  publishes:
    - { name: digest.added, description: A video got its digest., example: { id: abc, channel: Weekly } }
  consumes:
    - { event: video-digest/digest.added, filter: { channel: Weekly }, task: import-weekly }   # a trigger on that task
    - { event: feed/item.added, http: { method: POST, path: /api/ingest } }                     # one POST per event, retried
    - { event: portfolio/* }                                                                     # read from GET /api/events/stream, acked

provides:
  research:                                          # POST /api/call/<app>/research from another app
    description: Research a symbol and return a verdict.
    http: { method: POST, path: /api/research }
    timeout: 2m
    callers: [portfolio]                             # default: every app on this space; <hub>/<app> admits a call a hub forwards
  create:
    http: { method: POST, path: /api/capabilities/create }
    action:                                          # optional: offered in the command box and the Shortcuts panel
      title: Create todo
      template: todo                                 # news | calendar | todo
      effect: write                                  # read | write
      idempotent: true
      result: receipt                                # list | receipt | value
      inputs: [{ name: title, type: text, label: Title, required: true, query: true }]
  capture-image:
    http: { method: POST, path: /api/capture }
    capture:                                         # optional: offered in clients' capture picker
      kinds: [image]                                 # image, text, or both
      title: Capture
      i18n: { zh: { title: 随手记 } }
```

An optional `action.patterns` list defines full-sentence search templates with alternatives, optional phrases and named input slots; custom additions can also be stored through the Shortcuts API without changing the manifest. See [sentence patterns](shortcuts.md#sentence-patterns).

An `action:` block makes the capability something the operator runs directly; its inputs, results and rules are in [shortcuts.md](shortcuts.md#app-actions). A `capture:` block registers the capability as a target for client image or text captures; see [events.md](events.md#capture).

http deliveries and calls reach the app's declared `service` on loopback; the app trusts `x-space-event-id` / `x-space-caller` from there and dedupes deliveries on the event id (at-least-once).

### `storage`

Databases and blob stores. The full reference is in [storage.md](storage.md); the shape is:

```yaml
storage:
  database: sqlite                 # sqlite (default) | postgres; or a databases: list
  blobs: file                      # none (default) | file | s3; { backend: s3, fallback: file } for an app that must install everywhere
```

ai-space provisions what is declared and writes `DATABASE_URL`, `BLOB_URL`, `SPACE_APP_DATA_DIR` and, for S3, the `S3_*` credentials into `space.env`. Apps read the URL and connect with whatever client their language has; SQL written against the portable subset in storage.md runs on both backends.

### `backup`

Optional. Every app with a data directory is snapshotted daily without declaring anything; the section adjusts that or opts out. The reference is [backup.md](backup.md).

```yaml
backup: false                      # opt out; or a mapping:
backup:
  enabled: true                    # default: true; false opts out
  schedule: "0 3 * * *"            # default: the workspace hour with a per-app minute
  timezone: Asia/Shanghai          # optional IANA timezone for schedule (required in spec 2 when schedule is set)
  timeout: 90m                     # default: SPACE_BACKUP_TIMEOUT_MIN (30m)
  keep: { daily: 1, weekly: 1, monthly: 1 }
  include: [databases, files]      # add blobs for a filesystem blob store
  exclude: ["cache/"]              # on top of the built-in excludes
```

The task it registers is named `backup`; an app may not declare a task with that name unless it sets `backup: false`.

### `model`

The model tier the app's calls run on when a request to `/api/model/run` names no `model`, as a whole and per `tag`. Name tiers (`basic`, `junior`, `intermediate`, `advanced`) so the manifest fits any machine; they run on the runtime of the space's default. `runtime/tier` pins a runtime.

```yaml
model:
  default: junior                  # default: the space's default model
  tags:                            # keyed by the tag the app sends
    translate: basic
    curate: intermediate
```

`model: basic` is short for `model: { default: basic }`. The operator can override any of it per app and tag in Settings → Models, on the app's page; a model the request itself names is above both, so leave `model` out of requests and declare it here. The resolution order and the ledger's `modelSource` are in [model.md](model.md#app-models).

### `speech`

An app transcribes, speaks and streams dictation through `/api/speech/*` with its `SPACE_APP_TOKEN`; the space picks the provider (self-hosted or an API) and falls back on account and link failures ([speech.md](speech.md)). An app whose audio must stay on the operator's machines says so:

```yaml
speech:
  local-only: true                 # default: false; only self-hosted providers take this app's calls
```

A cloud provider in a fallback list is then skipped for the app's calls, and a cloud first choice is refused with a 403.

### `assistant`

**Not for a new app:** the way in to the AI is New conversation ([One way in to the AI](#one-way-in-to-the-ai)), which needs no section here. This is for an app that still has the assistant on its page: a chat with one of the app's own agents, served on the app's own origin ([Assistant](#assistant-on-app-pages), [assistant.md](assistant.md#the-manifest)). It shows only where the page has a tab of its own, never in the shell.

```yaml
assistant:
  agent: planner                   # required: the name of one of this app's agents
  placement: launcher              # launcher (default): the shared floating button | inline: the page places the drawer itself
  permission: default              # the tier every turn runs with: default (read-only) | acceptEdits | plan | bypassPermissions
  presets:                         # at most 8, shown before the first message
    - { label: Plan today, prompt: Put today's tasks in order, send: true }
i18n:
  zh:
    assistant:
      presets: [{ label: 排今天, prompt: 帮我排今天的顺序 }]   # in the order of assistant.presets, at most as many
```

| Key | Type | Notes |
| --- | --- | --- |
| `agent` | string | Required. An agent declared under `agents`; any other name rejects the manifest. The page cannot name another. |
| `placement` | enum | `launcher` (default) or `inline`. |
| `permission` | enum | The permission tier of the agent chat route: `default` (no permission mode: the read-only default), `acceptEdits`, `plan` or `bypassPermissions`. Every turn runs with it; the page cannot change it. |
| `presets` | list | Each `{ label, prompt, send? }`: `label` at most 40 characters, `prompt` at most 2,000; `send: true` sends the prompt at once, otherwise (the default) it fills the message box. |

A package's spec-2 release manifest takes the same section with the same checks.

### `checks`

The day's work an operator should be able to look at: whether today's import ran, whether today's digest was published. The status page ([ops.md](ops.md#inspections)) reads each check every five minutes and shows one of **done**, **pending** (not done, not due yet), **late** (not done after `due`, or not done with no `due`), **off** (nothing is due today) and **unknown** (unreachable, or a field is missing). A check is not a fault: it never opens an incident or sends a notification. Execution failures stay with the task; a check says whether the outcome is there.

```yaml
checks:
  - name: hk-today                                 # unique in the app; the page's id is <app>/<name>
    title: Hong Kong bars for today
    description: Today's session is in the database.   # optional
    http: { path: "/api/sync-status?market=hk" }   # GET on 127.0.0.1:<service.port>
    when: [{ path: $.today.open, eq: true }]       # optional: when one fails, the check is off today
    done:                                          # every assertion holds: done
      - { path: $.today.done, eq: true }
    due: "18:00"                                   # optional; before it, not done is pending
    timezone: Asia/Hong_Kong                       # required by due and by `today` assertions
```

An assertion is a field path (`$.a.b`, `$.items[0].count`) and one operator:

| Operator | Holds when |
| --- | --- |
| `exists: true` | the field is present and not null |
| `eq: <string, number or boolean>` | the field equals it |
| `lt: <n>` / `gt: <n>` | the field is a number below / above it |
| `age: 26h` | the field is a timestamp with a zone, younger than the duration |
| `today: true` | the field is a timestamp with a zone whose local date in `timezone` is today |

Business calendars belong to the app: a market app answers `open` and `done` for the session it expects today and lets `when` turn holidays off, instead of the page guessing. A check needs a `service`. `GET /api/checks` lists the checks of every active app on this space with the URL to read and the `i18n` titles; the inspection page shows peers through their own page's snapshot.

### `deploy`

What `space app deploy` runs in the app directory after it checks out a new revision and before the service restarts. Nothing here runs at boot or on a sync: a deploy is the only time an app is built.

```yaml
deploy:
  install: bun install --frozen-lockfile   # default when the checkout has bun.lock; [] for none
  check: [bun run typecheck, bun test]      # must pass before anything is built
  build: bun run build                      # the artifacts the service runs from
```

Each key takes one command or a list (at most 10), run in order by `/bin/sh -c` in the app directory with the deploying shell's environment (the hook's repository variables removed, the Bun running the deploy first on `PATH`), not the service's: a test never sees the production `DATABASE_URL`. The first command that exits non-zero stops the deploy. `space app deploy APP --rev REV`, run on the host (normally as the whole body of the app's post-receive hook, template `skills/space-app/templates/deploy/post-receive`):

1. puts `REV` into `<workspace>/apps/<app>/`: with `--git-dir` the directory is that bare repository's work tree (`git read-tree -u --reset`, which leaves the bare repository's `HEAD` on its branch); without it the directory is a clone and is `reset --hard`; without `--rev` the commands run on what is already there (an rsync deploy);
2. parses `space.yaml` as a sync would, so a manifest the space would reject fails here;
3. runs `install`, `check`, `build`;
4. syncs the app, restarts its unit unless the sync already did (under `SPACE_SUPERVISOR=space`; otherwise it says the operator's unit needs a restart), and waits up to 30 seconds for `service.health`.

The bare repository of an app deployed by push is `<workspace>/repos/<app>.git` (ai-space's own is `repos/ai-space.git`, [install.md](install.md)): `git init --bare` there, the hook template as its `hooks/post-receive`, and a `deploy` remote in `<workspace>/app-src/<app>` pointing at it. That is where the Fix Engineer's deploy looks for it ([feedback.md](feedback.md)). A workspace made before this kept them at `~/<app>.git`; moving one is `mv`, the path in its hook, and the URL of every remote that names it (on this machine and on the ones that push to it). An app whose `apps/<app>` is a clone needs no bare repository at all.

A failure in steps 2 and 3 puts the previous tree back and runs its install and build again, so the files match the process that keeps running, and exits 1 without touching the service. The build runs in the live directory while the old process keeps serving, so the host needs memory for both; a Bun app that runs TypeScript directly has no `build` and only `check`s.

### `notify`

Outbound notifications to chat apps (Telegram, Discord, Slack, Feishu, DingTalk, WeCom, Bark, ntfy, a generic webhook). The full reference is in [notify.md](notify.md). Channels and their credentials are configured once by the operator in `<workspace>/.env`; the app only says which of them it may use:

```yaml
notify:
  default: ops                     # channel used when a request names none; default: default
  channels: [ops, trades]          # channels this app may name; default: [default]
  title: My App                    # tag in the first line of every message; default: the app title
  window: 10m                      # default dedup window for keyed messages; default: 10m
```

The app sends one HTTP request and never touches channel markup or credentials:

```
POST ${SPACE_API_URL}/api/notify
Authorization: Bearer ${SPACE_APP_TOKEN}
{ "level": "alert", "title": "Feed stalled", "text": "No items for 3 hours.", "url": "https://…", "key": "feed-stalled" }
```

`level` is `info` (default), `success`, `warn`, `alert` or `report`; `text` is plain text; `image` is optional. The call returns as soon as the message is queued. Naming a channel outside `channels` is a 400; sending when no channel is configured succeeds and is recorded as skipped, so an app never fails because notifications are not set up. Shell tasks use `bun src/index.ts notify`, agents use the shared skill `space:notify`. Tasks can ask the scheduler to notify on failure or success with `notify: { when: [error, ok], channel: ops }` and no app code at all. A notification that asks the person something can carry `reply` (one of the app's own agents and a session, or an Orders topic) and up to three `actions`; the panel's inbox then takes the answer and sends it there, or publishes `space/inbox.action` for the app to handle ([notify.md](notify.md#replying-from-the-inbox)). Both are optional.

## Repository

Every app is a git repository from the first minute, created by `new-app` (below) or by hand following the same steps:

1. The directory is initialised with the template and committed.
2. If GitHub is configured, a **private** repository named after the app is created under the configured owner and set as `origin`, and the first commit is pushed. Nothing else changes when GitHub is not configured: the app is complete locally, and `origin` can be added later.
3. `repo:` in `space.yaml` records the origin URL.

GitHub configuration lives in `<workspace>/.env` only:

```
# GitHub: set to create a private repository for every new app. Empty = local only.
# GH_TOKEN=                      personal access token with repo scope; gh reads this name natively
# SPACE_GITHUB_OWNER=            user or organisation that owns new repositories
# SPACE_GITHUB_VISIBILITY=private
```

The token reaches `gh` only through the environment of the child process ai-space spawns. It is never written into the app directory, `space.yaml`, `space.env` or a log line. `new-app --no-github` skips the step for one app.

What a repository must never contain: `.env` and any `.env.*` except `.env.example`, `space.env`, `data/`, database files, tokens, or personal data. The template `.gitignore` is:

```
.DS_Store
node_modules/
.venv/
.env
.env.*
!.env.example
data/
*.db
*.db-wal
*.db-shm
*.log
```

Two documents ship with every app. `README.md` is for users. `AGENTS.md` is for agents and new maintainers and follows a fixed skeleton so any agent knows where to look: rules, stack and runtime model, directory map with the core files marked, conventions, commands, environment variables, deployment, known pitfalls. The known-pitfalls section is the one that pays for itself; record every trap the moment it is hit.

Commit messages follow Conventional Commits, as in ai-space itself.

## Lifecycle

| Step | Command | What happens |
| --- | --- | --- |
| Create | `space app new <name> [--dir D] [--title T] [--port N] [--no-github]` (also `bun run new-app`) | Copies the `space-app` skill's `templates/`, fills in the name, title and port, `git init` and first commit, private GitHub repository under `SPACE_GITHUB_OWNER` when configured, registers nothing else: the directory under `apps/` is the registration. The shared skill [`space-app`](../skills/space-app/SKILL.md) covers adopting an existing project and every later change. |
| Validate (planned) | `bun run validate [<dir>]` | Parses `space.yaml` against the schema and the semantic rules (unique ports, referenced files exist, placeholders resolvable). Exit code 1 with one line per problem. |
| Deploy | `space app deploy <name> --git-dir <workspace>/repos/<name>.git --rev main` on the host, the body of the post-receive hook | Checks out the revision, runs the manifest's [`deploy`](#deploy) commands (install, type check, tests, build), and only when all pass syncs and restarts the service; a failure restores the previous tree and leaves the service running. |
| Sync | automatic on boot and on `POST /api/apps/sync` | Discovers every `apps/*/space.yaml`, provisions storage, registers tasks, starts services, publishes agents and widgets. Idempotent. |
| Pause / archive | edit `status:` and sync | Tasks and service stop; storage stays. |
| Remove | Uninstall in the app's menu in the panel, or `DELETE /api/apps/<name>`, or delete the directory and sync | The service is stopped (the space's unit is removed under `SPACE_SUPERVISOR=space`, even when removing by hand and syncing; otherwise through the operator's `SPACE_SERVICE_STOP` command, not when removing by hand), the directory leaves `apps/` (a checkout goes to `<workspace>/trash/`, a symlink is unlinked), tasks are marked orphaned, agents and widgets disappear. `<workspace>/data/<name>/` is kept until removed by hand, and so are the repository, an operator's unit file and the hostname: retiring an app for good means also `systemctl disable` of such a unit, dropping its tunnel ingress and archiving its repository. See [panel.md](panel.md#arranging-hiding-and-uninstalling-apps). |

Sync rejects an app whose manifest fails validation and keeps the previous good state for that app; other apps are unaffected.

## What ai-space provides

Every conforming app can rely on these being present.

Environment, always:

| Variable | Meaning |
| --- | --- |
| `SPACE_APP` | The app name. |
| `SPACE_APP_DIR` | Absolute path of the app directory. |
| `SPACE_APP_DATA_DIR` | Absolute path of `<workspace>/data/<name>/`. |
| `SPACE_API_URL` | Base URL of the Space API, loopback. Written to `space.env`. |
| `SPACE_NAME` | What this space calls itself ([machines.md](machines.md)); the name a hub and other machines know it by. Written to `space.env`. |
| `SPACE_APP_TOKEN` | Per-app bearer token for the Space API; identifies the app on `POST /api/notify`, `POST /api/events`, `GET /api/events/stream`, `POST /api/call/*`, `POST /api/model/run`, `/api/speech/*`, `/api/agents/*`, `/api/talks`, the `/api/chat/*` routes, and app-readable read endpoints (`GET /api/apps`, `/api/services`, `/api/peers`, `/api/checks`, `/api/space/uptime`). Written to `space.env`. |
| `PORT` | For services, and for the app's http and command tasks: the declared `service.port`. |
| `SPACE_AGENT_ID` | For an agent's chat turn: the agent's id, `<app>/<agent>`. A command the agent runs can record it next to the runtime's own session id, so that an app allowed to reach that agent can continue the conversation later. The turn's `SPACE_API_URL` is this Space's own, whatever a `.env` says, and its `PATH` starts with this Server's `bin/`, so `space` in a turn is always this Space's. |
| `SPACE_TRIGGER` | For task runs: `schedule`, `manual` or `event`. With events, `SPACE_EVENT` (the latest) and `SPACE_EVENTS` (all, or past 100 KB the newest that fit, with `SPACE_EVENTS_TRUNCATED` counting the rest; [scheduler.md](scheduler.md#what-a-run-sees)) as JSON. |

Environment, when declared: `DATABASE_URL` (or `DATABASE_URL_<NAME>` for several), `BLOB_URL`, `S3_*`.

A development copy of an app (its source run by hand on a spare port) takes these from `space app env <app> --dev [--data <dir>]`: the app's token and API URL, with `SPACE_APP_DATA_DIR`, every database and the blob store in a scratch directory ([storage.md](storage.md)). The plain `space app env <app>` and `space.env` hold the installed app's real data paths; a dev server started from them reads and writes the person's data.

API, for apps and their agents:

| Route | Purpose |
| --- | --- |
| `GET /api/apps` | Every app with its status, agents and widgets; an app reading it with its own token gets each app's public `url`, never the loopback form a person's client at this machine is given ([router](router.md#a-viewer-at-this-machine)). |
| `POST /api/apps`, `PATCH`/`DELETE /api/apps/:app` | Create a manifest-only app, hide an app, uninstall an app (service stopped, directory out of the workspace, data kept). |
| `GET /api/tasks`, `POST /api/tasks/:id/run` | Inspect and trigger the app's own tasks. |
| `POST /api/events`, `GET /api/events` | Publish an event for other apps (`{ name, data }`, stored as `<app>/<name>`); read recent events. |
| `GET /api/events/stream`, `POST /api/events/ack`, `GET /api/events/:id`, `GET /api/deliveries` | Stream deliveries to the app, ack them, read an event with its deliveries ([events.md](events.md)). The stream and ack also serve external consumers, programs outside the space with their own operator-made credential ([events.md](events.md#external-consumers)). |
| `POST /api/call/:app/:capability`, `GET /api/capabilities`, `GET /api/calls` | Call another app's capability as this app; the catalogue (a peer's apps carry its `health` and `asOf`); call history. |
| `GET /api/widgets` | Every widget's latest payload (used by the panel). |
| `POST /api/widgets/:app/:name/action`, `POST /api/widgets/:app/:name/refresh` | Send a declared widget action (`{ action, value? }`) to the widget's source, or read the source again; both answer `{ ok, widget }` with the fresh card. Operator only, as the panel calls them; an app token is refused ([Views, copy and actions](#views-copy-and-actions)). |
| `POST /api/agents/:app/:agent/chat` | One chat turn, streamed as server-sent events; `sessionId` continues a session. |
| `POST /api/talks`, `GET /api/talks?ref=`, `POST /api/talks/:id/messages` | Start a conversation in the Space about something of the app's, follow it, go on with it ([Conversations an app starts](#conversations-an-app-starts)). |
| `POST /api/notify`, `GET /api/notifications?app` | Send a notification; read the app's own delivery history. |
| `POST /api/model/run` | One model call for the app, counted in the ledger ([model.md](model.md)). |
| `POST /api/speech/transcribe`, `POST /api/speech/speak`, `WS /api/speech/live` | Speech for the app on the space's providers, with fallback and a ledger ([speech.md](speech.md)). |
| `/api/chat/threads…`, `/api/chat/widget.js` | Conversations with history and images, kept by the space per app, and the widget that shows them on a page; [not for a new app](#chat) ([chat.md](chat.md)). |
| `/_space/bar.js`, `/_space/talk.js`, `/_space/usage.js`, `/_space/feedback.js` | On the app's own origin, for its page: [the system bar](#the-system-bar), [the conversation beside it](#one-way-in-to-the-ai), [time in use](#usage), [Fix this](#fix-this). Served through the router and to installed packages; 404 on an app's bare port, so a page works without them. |
| `GET /api/spec` (planned) | The spec version and JSON Schema this ai-space enforces. |

Mutating routes require the bearer token from `SPACE_API_TOKEN`, or the app's own `SPACE_APP_TOKEN` where the route acts on behalf of one app.

An app never calls the model gateway (`/api/model-gateway/*`) or a vendor's API for text, pictures or speech: it declares what it needs and calls `/api/model/*` and `/api/speech/*`, which choose the model, keep the ledgers and may themselves answer through a model gateway ([model-gateway.md](model-gateway.md#who-may-call-it)). The model gateway takes only tokens ai-space issues to its own processes.

### Conversations an app starts

A button that sets an AI to work on something (do this task, plan it, change that project) starts a conversation in the Space instead of a model call: `POST /api/talks` with `{ ref, title, text }`, and `project` for work in a Develop project's folder. The conversation is the person's: they see it, answer it, approve what it asks and go on with it, and the app reads its state and last words by `ref`. ai-space asks the person before an app's first one, and for each folder; until then its state is `needs-you`, and an app shows that instead of an error. On the page,

```html
<script src="/_space/talk.js" defer></script>
```

(the script of [One way in to the AI](#one-way-in-to-the-ai)) gives `spaceTalk.start({ ref, title, text, project?, agent? })` and `spaceTalk.open(id)`, which shows it beside the app. An app does not build its own runner, transcript or approval buttons for such work. See [talks.md](talks.md).

### Chat

**Not for a new app:** see [One way in to the AI](#one-way-in-to-the-ai). What follows is for an app that still has a chat on its page.

Such an app does not build the chat: it proxies `/space/chat/*` on its own origin to `${SPACE_API_URL}/api/chat/*` with its `SPACE_APP_TOKEN` (the page never holds the token and cannot reach ai-space itself), loads `/space/chat/widget.js` (a script element created at runtime: a bundler that builds the page, like Bun's HTML import, would otherwise try to resolve it at build time) and mounts `SpaceChat.mount(el, { scope, context })`. The space keeps the threads, messages and images per app under the app's own `scope` (`note:12`, `calendar`); the app hands over, on every turn, what the model should read first (`context()`), its presets and the actions it wants under an answer, and styles the widget with `--sc-*` tokens. The rest, the model, streaming, images the model can see, the ledger, is the space's; the person can pick the chat's model in the widget, stored per app, over the app's `model`. The proxy forwards every method (the model pick is a `PUT`). See [chat.md](chat.md).

### Usage

An app page can let the space count the time it is in use with one line in its `<head>`:

```html
<script src="/_space/usage.js" defer></script>
```

A page that Bun's HTML import (or another bundler) builds must add the script at runtime instead, because the bundler tries to resolve `/_space/usage.js` at build time and fails: `<script>(function(){var s=document.createElement("script");s.src="/_space/usage.js";s.defer=true;document.head.appendChild(s)})()</script>`.

This is recommended, not required. The script keeps a random id per browser tab and sends a heartbeat to `/_space/usage/beat` on the page's own origin every 30 s, while the page is visible and had input in the last 2 minutes. The router forwards `/_space/*` to ai-space and names the app, so the page needs no token and no CORS. Only the time in use is recorded. The script sends nothing about the person, the page's content or what they do in the app. Opens from the panel are counted for every app, with or without the script. Without the router (an app reached on its port) the heartbeat has nowhere to go and fails silently. See [usage.md](usage.md).

<a id="feedback"></a>

### Fix this

Fix this (随手改) is a button on an app's page: the person says what is wrong and the Fix Engineer changes the app. Every page loads its script, added the same way (at runtime when a bundler builds the page):

```html
<script src="/_space/feedback.js" defer></script>
```

- **In a tab of its own** the page has the button in its bottom-right corner, when the owner turned it on for the app (Settings › Fix this). It steps aside for the page's controls and toasts ([feedback.md](feedback.md#out-of-the-way)), so an app adds no padding or offset for it.
- **In the shell there is no button**: nothing floats over an app there. The person asks for the change in New conversation, whose agent is told where the app's source is and how a change is finished ([panel.md](panel.md#an-app-without-an-agent)). In a frame the script only lets the Preview of the Develop page pick an element.

What the person sends goes with the page's context to the Fix Engineer, who fixes the app in its `app-src/<app>/` checkout and deploys it through the app's channel. Both ways follow the app's `AGENTS.md`: keep its rules, checks and deploy channel current. See [feedback.md](feedback.md).

<a id="assistant-on-app-pages"></a>

### Assistant

**Not for a new app**, for the same reason as [Chat](#chat), and never shown in the shell: in a frame the script adds nothing.

A page of an app that declares [`assistant:`](#assistant) loads one more script, the same way:

```html
<script src="/_space/assistant.js" defer></script>
```

It asks `GET /_space/assistant/config` and shows nothing when the app has no assistant or nobody signed in is looking. Otherwise it adds the assistant to the shared floating button (or, with `placement: inline`, to the place the page gives it): a drawer that chats with the manifest's agent through `/_space/assistant/*` on the page's own origin, with the machine and model pick, pictures and dictation. The conversation is the agent's, so it also shows in the panel's history. On a host with no access layer in front, without the router or on an older ai-space, it does nothing. See [assistant.md](assistant.md).

## App pages

### Where a page is shown

An app opens inside the shell. The shell has the one header; the page is a frame under it, and conversations and other things open in a pane at its right:

```
┌─────────┬───────────────────────────────────────────┬──────────────────────┐
│ rail    │ icon Notes  All|Pinned  ⌕ Search  + Note  │ New conversation  ×  │
│         │              New conversation  ↻  own tab │                      │
│ Home    ├───────────────────────────────────────────┤                      │
│ Notes   │                                           │  In view: Budget     │
│ Todo    │  the app's page                           │ ┌──────────────────┐ │
│         │                                           │ │ message          │ │
│ All  ⚙  │                                           │ └──────────────────┘ │
└─────────┴───────────────────────────────────────────┴──────────────────────┘
```

- **The header is the shell's** (one line; two here to fit): the app's icon and name, the controls [its page marks](#the-system-bar), then New conversation, reload and the app's own tab. Nothing floats over the page.
- **The page's width is not the window's.** Beside an open pane the app gets about two thirds of what the rail leaves, and the person can drag it down to a third; on a dashboard it can be a card, and the app itself can stand in the pane. In the frame `innerWidth` and media queries are the page's own width, so lay out by those (or container queries), never by `screen.width` or the kind of device, and let a change of width while the page is open lose nothing.
- **Under 900 px** the shell shows one thing at a time: the page has the whole width, and a conversation covers it.
- **The same page also opens in a tab of its own**, with its own header. An app on a site the shell cannot frame opens only there.

### Page rules

Every page keeps three rules, in the shell and in its own tab. The package template (`skills/space-app/package-template/public/`, [app-studio.md](app-studio.md)) has all three, the marked header and the space's scripts; the page of the spec-1 template (`skills/space-app/templates/`) is a bare start with the marked header and the scripts, and gets the three rules with its first real content. The app template styles in style-book (`cream-chat`) carry them too.

1. **Full-bleed.** The app's layout is its viewport (the frame, or the tab) and fills it edge to edge, on a desktop and on a phone. No page padding, outer border, rounded card or shadow around the app as a whole, and no "wall" color showing around it. Regions (sidebar, toolbar, content) reach the edges and are separated by 1px rules. A reading column may cap its width inside a region; the region's background still reaches the edges.
2. **Chinese and English.** Every visible string (headings, buttons, placeholders, empty states, errors, `title`, `aria-label`, `<title>`, date and time formats) comes from a dictionary with `zh` and `en`, and a visible switch (中 / EN) changes it at once. The page resolves its language from the `?lang=` hint the panel adds ([i18n.md](i18n.md#apps)), then the choice saved in `localStorage`, then `navigator.languages`, then English. A spec-1 manifest declares `url: /?lang={lang}` (or the full URL with that query) so the panel can pass its language; a package (spec 2) declares nothing: its tile opens the Space's entry `/_space/apps/<app>?lang={lang}&accent={accent}`, which hands the page `?lang=` (and `?accent=`) through its ticket ([app-packages.md](app-packages.md#application-entry-gateway)). A page saves the `?lang` it received, so a later visit without it keeps that language, and its 中 / EN switch saves the new choice and keeps a `?lang` already in the address in step, so a reload keeps it too. Either way the manifest gives an `i18n: zh:` title and description. Text written by people, agents or models is shown as written; error messages the server returns are mapped to the page's language or returned as codes.
3. **Theme toggle.** One visible button cycles follow system → light → dark. The default follows the system, the choice is saved in `localStorage`, and an inline script in `<head>` applies it before the first paint, so a dark page never flashes white. Colors are tokens; the dark set is written under `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { … } }` and again under `:root[data-theme="dark"] { … }`. A page on the [UI kit](ui-kit.md#accent) also takes the panel's accent: its spec-1 manifest declares `url: /?lang={lang}&accent={accent}`, and the same inline script reads `?accent=<light>.<dark>`, saves a valid value under `space.accent`, and sets `--accent` from it (or from the saved value) in an unlayered `<style>`. Only the accent follows the panel; the page's mode and the rest of its palette are its own.

The `<head>` part, before any stylesheet that paints (the rest, the dictionary and the two controls, is in the package template's `public/app.ts`):

```html
<script>
  (function () {
    var d = document.documentElement, q = new URLSearchParams(location.search);
    var get = function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } };
    var t = q.get("theme") || get("my-app.theme");
    if (t === "light" || t === "dark") d.dataset.theme = t;
    var l = q.get("lang") || get("my-app.lang") ||
      ((navigator.languages || [navigator.language]).find(function (x) { return /^(zh|en)/i.test(x); }) || "en");
    d.lang = /^zh/i.test(l) ? "zh-CN" : "en";
  })();
</script>
```

### The system bar

Inside the shell an app has one header, the shell's: its icon and name, the app's own controls, then what every app has (New conversation, reload, its own tab). The app keeps its header for its own tab and marks it, so that the shell can fold it away and draw its controls:

```html
<!-- In <head>, before the stylesheet: runs only in a frame that has the bar over it. -->
<script>if (self !== top && /^space-bar /.test(name)) document.write('<script src="/_space/bar.js"><\/script>');</script>

<header class="bar" data-space-bar>
  <img class="logo" src="icon.svg" alt="" /><h1>Notes</h1>
  <a href="#" aria-label="Back" data-space-item="back">…</a>
  <span id="count" data-space-item>12 notes</span>
  <div role="tablist" aria-label="View" data-space-item><button role="tab" aria-selected="true">All</button>…</div>
  <input type="search" placeholder="Search" data-space-item />
  <button aria-label="Refresh" data-space-item><svg>…</svg></button>
  <button data-space-item="main"><svg>…</svg><span>New note</span></button>
  <div class="prefs">…the 中 / EN switch and the theme button, not marked…</div>
</header>
```

- **`data-space-bar`** marks what folds away: the header, and anywhere else the page repeats its logo, its name or the two switches. A page with a header per view marks each; the one in view speaks.
- **`data-space-item`** marks a control inside it that moves to the shell's bar. A button or a link shows its first `<svg>` and its words (`aria-label` alone when it has none); `aria-pressed`, `aria-selected` and `disabled` are followed. A group of buttons is drawn as places to switch between. A field with its `placeholder` (drawn as a search when it is one: `type="search"`, `enterkeyhint="search"` or inside `role="search"`), a checkbox, a file field, a `<select>` and plain words (what is open, how many) work as they are. `="main"` is the page's one main action, `="back"` the way out of what is open: mark that only while something is open.
- A menu or a dialog a control opens belongs outside the marked header, which has no height and hides what is in it. One that must stay inside needs `position: fixed; visibility: visible`. It opens near the top of the page: the button pressed is in the shell's bar.
- **What does not fit scrolls sideways** in the bar, and the main action stays in sight. On a phone, and in a slim right pane where the controls do not fit beside the pane's own, the bar is a second line under the head. The shell's own buttons (reload, own tab, close) never give way.
- **Mark every control the person needs**, at most 16: what is in a folded header and not marked cannot be reached in the shell. A password field is never moved: keep it in the page. Full screen cannot start from the bar, so its button stays in the page too. A second row of controls belongs in the page, under the header, and stays there. The logo, the name, the language switch and the theme button are not marked: the shell shows its own.
- A press in the bar is a `click` on the page's own control, and typing sets the field and fires `input` (`Enter` fires `keydown`, then submits its form), so the page keeps its handlers. A file field's `click()` or `showPicker()`, `clipboard.writeText`, `execCommand("copy")` and `window.open` work within 5 seconds of the press, once for each press: the click was in the shell's page, so the shell does them for the page (`window.open` returns `null` then, and a field that takes a whole folder must be pressed in the page). `focus()` and `showModal()` bring the keys to the page too. A menu the page opens under a marked button lands at the top of the page.
- **Language and theme follow the shell** while its bar is there, and change while the page is open. The script sets `data-theme` on `<html>` and fires `space-bar` on `window` with `detail: { lang: "zh" | "en", theme: "light" | "dark" }`; the page repaints with them and does not save them.
- `<html data-bar="space">` is set while the header is folded. What sticks under the header (`top: 56px`, `calc(100vh - 56px)`) reads the height from a variable that is `0px` then.

In a tab of its own, as a card on a dashboard, in an older ai-space or when the shell does not answer within 3 seconds the page has its own header. The page tells its controls only to the panel its framed session was made for (a package) or to a page of its own site (a source app), and the shell draws what it says as text and masks, never as markup (`src/space/app-bar.ts`, `src/web/app-bar/bar.ts`, `src/web/shell/AppBar.tsx`).

<a id="the-microphone"></a>**The microphone.** A page that records calls `navigator.mediaDevices.getUserMedia({ audio: true })` when the person presses its button, in the shell as in a tab. A source app's frame has the microphone. A package's has not: there the script passes the wish on, the shell asks the person ("Notes wants to use the microphone": Allow, Not now), and the promise settles with a `MediaStream` or with a `NotAllowedError`. The page is not loaded again and nothing typed is lost.

- The wait can be as long as the person thinks: show that the page is asking, and take a second press as one.
- When it is refused the shell says why and leads to the switch. The page says only what did not happen ("nothing was recorded"), in a short line. In a tab of its own it is the page that says where the switch is: the icon at the left of the address.
- The answer is kept for the app and changed in Settings › Permissions ([permissions.md](permissions.md#the-microphone)). When it is taken back, the tracks end (`ended`).
- `navigator.permissions.query({ name: "microphone" })` still says `denied` in a package's frame: do not hide the button by it. Only sound is lent: a request with `video` is refused, and so is any request of a page without the script. After a press in the shell's bar an `AudioContext` may stay `suspended` until the page itself is pressed; `MediaRecorder` records at once.

### One way in to the AI

An app has no chat, question box or assistant button of its own. The person presses **New conversation** in the header over the app: a conversation with the app's [first agent](#agents) opens beside it, and the app stays as it is. The page loads one script and does three small things ([talks.md](talks.md#one-way-in) has the shapes and limits):

```html
<script src="/_space/talk.js" defer></script>
```

```js
// What is on screen: names and ids, never a document's text. Again whenever it changes; null for nothing in particular.
spaceTalk.context({ summary: "Note “Budget”", items: [{ kind: "note", id: 12, title: "Budget", open: true }] });
// The page's own "ask about this" button: a new conversation with these words in its box, not sent.
spaceTalk.compose({ selection: "the words picked on the page", text: "" });
// The app's agent answered and may have changed something: read the data again, keep what is being typed.
spaceTalk.onAnswer(() => reload());
```

- **Every use is optional.** `window.spaceTalk` is there once the script has loaded, and not at all on the app's bare port or in an older ai-space; `compose` is also missing for an app opened from another Space. Hide a button that needs it.
- **The agent does the work**, with [the app's commands](#agents). What `context` names by id, a command must be able to read.
- **Other calls to a model.** A button that sets an AI to work on something starts a conversation ([Conversations an app starts](#conversations-an-app-starts)). One answer that the app shows itself (a summary, a translation, a picture) is a [model call](model.md).

### Look

The built-in apps share one stylesheet, served at `/_space/ui.css`; a page that wants the same look links it as [ui-kit.md](ui-kit.md) describes.

In a tab of its own in the desktop client, the client's bar takes the colour of the app in front, as Safari's tab bar and Android Chrome do ([electron-desktop.md](electron-desktop.md#the-bar-follows-the-app)). Without anything declared it takes the page's background; to choose the colour, declare `<meta name="theme-color">`, one per scheme with `media`: `<meta name="theme-color" content="#f6ead8" media="(prefers-color-scheme: light)">` and `<meta name="theme-color" content="#2b2118" media="(prefers-color-scheme: dark)">`. A page whose theme button overrides the system scheme sets the meta's `content` to match when it switches; the bar follows the change. Use an opaque colour (one with transparency is ignored).

### Checking a page

Before shipping a page, look at it in both places:

- **In its own tab**, at 1440 px and 375 px wide, in both languages and both themes: nothing frames the app, every string switches, and the theme button cycles and survives a reload.
- **In the shell** (`/#/app/<name>` of the panel), at the same two widths. Every control the person needs is in the header and works, and no header, logo, language switch or theme button is left in the page. Then press New conversation: "In view" names what is on screen, and the page beside the pane is still whole, with nothing cut off or scrolling sideways. Change the panel's language and theme with the page open; it follows.

`bun skills/app-fix/verify-app.ts <page url>` does the mechanical part of the first: it screenshots the page at both widths in both languages and both themes and reports console errors, failed requests, horizontal overflow, an outer frame or a layout of cards on a wall, `<html lang>` and a background that do not follow the hints, text under 3:1 contrast, field values and button labels cut off, raw Markdown shown as text, 12-hour times and US dates in a Chinese page, raw time zone names, the template's placeholder copy, two input problems (a field under 16 px at phone width, Enter sending while an input method composes), the language order (a `?lang` hint beats the saved choice, a reload keeps the 中 / EN switch's choice, a page without a switch), native date and time inputs, `alert`/`confirm`/`prompt` in the page's own scripts, and an icon that is still the template's (or none). For an installed package, `--app <name>` opens it through `space app open` and carries the session into every combination. In a workspace the script is at `.claude/skills/app-fix/verify-app.ts`. A run with fewer than the eight combinations is marked `partial` and is not an acceptance run. Its report lists under `notChecked` what a person still has to look at: every string switching, the theme button cycling and surviving a reload, no flash before the first paint, dialogs and pickers that appear only after an interaction.

### Pages with a message box

**Do not build one in an app**: its messages to an AI are written in New conversation, which keeps these rules already. They are for what is left: an app that still embeds the space's chat widget or assistant ([Chat](#chat), [Assistant](#assistant-on-app-pages)), and ai-space's own pages. Of the four, the first also holds for a field whose words make one result the app shows itself (a picture, a translation).

| # | Rule | How to check | Passes when |
| --- | --- | --- | --- |
| 1 | **Enter sends.** | Type and press Enter; press Shift+Enter; press Enter while an input method is composing (send a `keydown` with `isComposing: true`, or type Chinese with a real input method). | The first sends, the second adds a line, the third does neither. A line next to the box says so. On a touch screen Enter may stay a new line. |
| 2 | **The model can be picked.** | Look next to the box; pick a model, send, read the answer. | A picker sits by the box. Its options come from the space (`GET /api/agents` `modelOptions` for an agent, the chat widget's own picker for a model chat), never from a list in the app. A choice the space does not offer is refused with a message. The answer names the model that wrote it. |
| 3 | **Files can be attached.** | Attach a file from the box and send; attach two and remove one. | The message is sent with the file, the file's name shows under the message, the agent's answer used it, and each chosen file can be removed alone before sending. The limits (types, count, size) are visible. |
| 4 | **The answer keeps the content's language.** | With Chinese content, send a message, then switch the model (another runtime if there is one) and send again. | Both answers are in Chinese. A prompt written for a new session states the language the content is in. |

Rules 1 to 3 can be checked by a browser script; rule 4 needs the answers read. Report each of the four as passed or failed with what was seen; "not checked" is a failure.

## Full example

```yaml
spec: 1
name: notes
title: Notes
description: Personal notes with an agent that files and searches them.
icon: icon.svg
repo: https://github.com/example/notes.git

service:
  command: bun src/index.ts
  port: 8710
  health: /healthz

agents:
  - name: librarian                # the first agent: New conversation over the app talks to it
    title: Notes Librarian
    description: Files new notes, answers questions from the archive.
    prompt: agents/librarian.md
    tools: [Read, Grep, Bash(bun src/cli.ts find *), Bash(bun src/cli.ts add *)]   # not `delete`: the person is asked
    skills: [./skills, space:keep]

widgets:
  - name: recent
    title: Notes · Recent
    source: /api/widget/recent
    link: /#recent
    size: 2x1
    refresh: 2m

tasks:
  - name: weekly-review
    schedule: "0 9 * * 1"
    timezone: Asia/Shanghai
    run:
      agent: { use: librarian, prompt: prompts/weekly-review.md }

storage:
  database: sqlite
  blobs: file

backup:
  keep: { daily: 7, weekly: 4 }

notify:
  channels: [default, reports]
```

## Implementation status

| Area | Status |
| --- | --- |
| Workspace layout, app discovery, `space.env` | Implemented (`src/space/workspace.ts`, `src/space/storage/`) |
| `tasks`, `triggers`, `/api/events` | Implemented (`src/space/scheduler/`) |
| `events` (`publishes`, `consumes`), `provides`, deliveries, `/api/call` | Implemented (`src/space/bus/`, [events.md](events.md)): local and across peers, in agents' prompts, in the panel |
| `storage` databases and blob hand-over | Implemented; managed blob API pending |
| `backup` | Implemented (`src/space/storage/backup/`): daily snapshots, retention, weekly verify, `restore` |
| `notify`, `/api/notify`, `SPACE_APP_TOKEN` | Implemented (`src/space/notify/`, `skills/notify/`) |
| Top-level `spec`, `title`, `description`, `icon`, `url`, `status`, `repo` | Implemented (`src/space/manifest/manifest.ts`); `paused`/`archived` stop the app's tasks |
| `service` | Implemented (`src/space/services/`): under `SPACE_SUPERVISOR=space` one user unit per app (a LaunchAgent on macOS), reconciled on every sync, the environment file with `PORT`, logs from its journal (a log file on macOS); under `operator` the operator's units, probed, stopped through `SPACE_SERVICE_STOP`, logs through `SPACE_SERVICE_LOGS` |
| Router, `/api/router` | Implemented (`src/space/router/`): with `SPACE_ROUTER=caddy` every app's hostname is routed on the machine, no per-app registration ([router.md](router.md)) |
| `agents`, chat route | Implemented (`src/space/agents/`) on every chat runtime; `skills` listed in the agent's prompt per turn; `memory` mounted per turn with its index in the prompt, kept in Settings › Memory and `space memory` ([Memory](#memory)); not for scheduled agent tasks; an app reaches its own agents with its token, and every app's when the operator lists it in `SPACE_AGENT_CALLERS` ([panel.md](panel.md#apps-and-their-agents)) |
| Model service, `/api/model/run` | Implemented (`src/space/model/`) |
| Built-in model gateway, `/api/model-gateway/*` | Implemented (`src/space/gateway/`): passthrough of Anthropic Messages, OpenAI audio and OpenAI Images for ai-space's own runtimes and speech, never for apps ([model-gateway.md](model-gateway.md)) |
| Speech service, `/api/speech/*`, `speech` | Implemented (`src/space/speech/`): `voice-studio`, `speech-server`, `openai-compatible` and `minimax` providers; `dashscope`, live through an API and `clone` later ([speech.md](speech.md#later)) |
| The system bar, `/_space/bar.js` | Implemented (`src/space/app-bar.ts`, `src/web/app-bar/`, `src/web/shell/AppBar.tsx`) |
| New conversation beside an app, `/api/talks`, `/_space/talk.js` | Implemented (`src/space/talks/`, `src/web/talk/`, `src/web/shell/AppView.tsx`, [talks.md](talks.md)) |
| Chat service, `/api/chat/*`, the widget; the assistant, `/_space/assistant.js` | Implemented (`src/space/chat/`, `src/web/chat-widget/`, `src/space/assistant/`, `src/web/assistant-widget/`); kept for the apps that have them, not for a new one |
| `widgets`, `/api/widgets` | Implemented (`src/space/panel/`); views, copy, actions and refresh on the web panel (`src/web/widgets/WidgetBlocks.tsx`, `src/web/Tiles.tsx`), which the desktop client shows; the iPhone client ports them (`mobile/ios/AISpace/Core/WidgetInteract.swift`) |
| `pets`, `/api/pets` | Implemented (`src/space/panel/pet-spec.ts`, `src/space/panel/pets.ts`, `src/web/Pet.tsx`); this space only, not across peers; not in package manifests |
| Space mood, `/api/pets/mood` | Implemented (`src/space/panel/mood.ts`); read by the panel's Claude pet, the desktop client's pet on the desktop and the iPhone client's pet, and its `agents` by the panel's agent tiles (`src/space/panel/agent-states.ts`); this machine's turns only |
| `checks`, `/api/checks` | Implemented (`src/space/checks/`, `src/space/panel/api.ts`); read and shown by `src/space/ops/` ([ops.md](ops.md#inspections)) |
| Panel (web UI, layout, manifest-only apps) | Implemented ([panel.md](panel.md)) |
| `skills`, shared skills under `skills/` | Linked into `<workspace>/.claude/skills/` and `<workspace>/.agents/skills/` for sessions that run in the workspace (`src/space/skills.ts`); an agent's own, shared and other apps' skills indexed in its chat prompt; scheduled agent tasks not yet |
| JSON Schema (`schema/space.schema.json`), `validate`, `/api/spec` | Planned |
| `space app new`, its templates, GitHub repository creation | Implemented (`src/cli/app-new.ts`, `skills/space-app/templates/`) |

### Per-task model choice

An HTTP or command task that uses Space model calls may declare `model: codex/junior` next to `name` and `every`. This opts the task into operator model selection in the task panel. Honor the `x-space-model` request header (HTTP) or `SPACE_TASK_MODEL` environment variable (command) ahead of the app's default when calling `/api/model/run`. Use request-local state for concurrent HTTP tasks. Without this integration, omit `model`; the panel then makes no claim that it can change the task's model. See [scheduler.md](scheduler.md#model-selection-in-the-task-panel) for the contract and [runtimes.md](runtimes.md#capability-tiers) for the four tiers.

### Agent business verification

An agent target may set `verify: bun run verify-task` (inside `run.agent` in a manifest).
After the runtime succeeds, Space runs this app-owned command in the same directory and environment,
with the untruncated final answer on stdin and the same cancellation/timeout budget.
Nonzero exit, a missing verifier or timeout makes the task fail even if the agent exited successfully.
The agent and verifier receive `SPACE_AGENT_VERIFICATION=1`; apps can use it to tag task-owned drafts.
The verifier should check a structured final report and actual persisted outcomes, allowing a valid
no-work result but rejecting unfinished work. Existing targets without `verify` are unchanged.
Failed event-triggered runs use the existing bounded event redelivery (five total attempts with
backoff). Apps must reuse existing work on redelivery; manual runs without events are not auto-replayed.
